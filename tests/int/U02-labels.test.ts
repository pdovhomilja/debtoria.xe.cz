import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { F1, syntheticInvoicePdf } from "@/prisma/f1";
import { seedPriceList } from "@/prisma/price-list";
import { FakeBillingProvider } from "@/lib/providers/fakes/billing";
import { createFixtures, type Fixtures } from "./fixtures";
import { dealOnCase } from "./deal-setup";

// U02: the screens of one F1 case all the way to the agency's package speak human: no dictionary key,
// no enum, no raw document type, invoices by their number, percentages in the locale's format.
// MinIO is the outside boundary (in-memory bucket); the session row is real, the cookie is mocked.
const bucket = vi.hoisted(() => new Map<string, { content: Buffer; contentType: string }>());
vi.mock("@/lib/providers/storage", () => ({
  storage: {
    put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }),
    get: async (key: string) => bucket.get(key)!,
  },
}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { createClaimCase, addClaimItem, confirmClaimItem, activateCase } = await import("@/lib/services/claims");
const { orderLegalReview, respondToOrder, issueDocument } = await import("@/lib/services/legal-orders");
const { proposeTerms, approveDeal, confirmDeal } = await import("@/lib/services/deals");
const { runHandover } = await import("@/lib/services/handover");
const pages = {
  overview: (await import("@/app/[locale]/(panel)/panel/pripady/[id]/page")).default,
  documents: (await import("@/app/[locale]/(panel)/panel/pripady/[id]/dokumenty/page")).default,
  attorneyTab: (await import("@/app/[locale]/(panel)/panel/pripady/[id]/advokat/page")).default,
  deal: (await import("@/app/[locale]/(panel)/panel/dohoda/[id]/page")).default,
  attorneyOrder: (await import("@/app/[locale]/attorney/zakazky/[id]/page")).default,
  agencyPackage: (await import("@/app/[locale]/agency/cases/[id]/page")).default,
  agencyListing: (await import("@/app/[locale]/agency/listings/[id]/page")).default,
};

let f: Fixtures;
let caseId: string;
let dealId: string;
let offerId: string;
let orderId: string;
let attorneyId: string;
let legacyId: string;

async function render(userId: string, page: (props: never) => Promise<React.ReactElement>, locale: string, id: string): Promise<string> {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 600_000), mfaVerifiedAt: new Date() } })).id;
  return renderToStaticMarkup(await page({ params: Promise.resolve({ locale, id }), searchParams: Promise.resolve({}) } as never));
}

// What a person reads: the text between tags (no attributes, URLs or class names), spaces normalised.
const text = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
// E-mail addresses and file names are data, not labels: the key pattern would read "u02.test" as one.
const withoutData = (t: string) => t.replace(/\S+@\S+/g, " ").replace(/\S+\.(?:pdf|png|jpe?g)\b/gi, " ");

// t() returns the key itself when it is missing, so any dotted word (two parts or more) is a leak;
// parts of one letter are abbreviations (s.r.o.), not keys.
// Upper-case words of three letters or more are enums unless they are one of the abbreviations a
// person writes (currency codes, PDF, SMS); lower snake_case is a legacy enum value.
// The three modules are product names written in capitals in the dictionaries (spec, "the panel").
const ABBREVIATIONS = new Set(["CZK", "EUR", "PDF", "PNG", "JPEG", "SMS", "GDPR", "IOU", "VAT", "DPH", "IČO", "DIČ", "ČAK", "SPRAVOVAT", "VYMÁHAT", "PRODAT", "MANAGE", "COLLECT", "SELL"]);
const LEAKS: [string, RegExp][] = [
  ["dictionary key", /\b[a-z][a-zA-Z0-9]+(?:\.[a-zA-Z][a-zA-Z0-9-]+)+\b/],
  ["wizard key", /wizard\./],
  ["enum", /(?<![\p{L}\d-])\p{Lu}{3,}(?:_[\p{Lu}\d]+)*(?![\p{L}\d-])/gu],
  ["snake_case value", /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/],
];
// Raw document types are lower-case English words; on a Czech page they can only be leaks.
const RAW_DOC_TYPE = /\b(?:invoice|reminder|presuit-draft|presuit-issued|lawsuit-draft|lawsuit-issued|claim-statement|evidence-list|assessment-sheet)\b/i;

function expectHuman(html: string, where: string) {
  const t = withoutData(text(html));
  for (const [what, re] of LEAKS) {
    const found = [...t.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`))].map((m) => m[0]).filter((w) => !ABBREVIATIONS.has(w));
    expect(found, `${what} on ${where}`).toEqual([]);
  }
}

beforeAll(async () => {
  f = await createFixtures(db);
  await db.config.create({ data: { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } } });
  await seedPriceList(db);
  await db.subscription.create({
    data: { orgId: f.A.org.id, planCode: "SCALE", period: "MONTH", status: "TRIALING", trialEndsAt: new Date(Date.now() + 864e5), currentPeriodEnd: new Date(Date.now() + 864e5) },
  });
  await db.config.create({
    data: { key: "d2", environment: "sandbox", status: "TEST", value: { bindingMoment: "SECOND_APPROVAL", feePaidBeforeU3: false, purchasePriceBeforeU3: true, contractSignature: "SANDBOX_QES", completionVerifiedBy: "SUPPORT" } },
  });
  await db.config.create({ data: { key: "d3", environment: "sandbox", status: "TEST", value: { u1MaxDays: 14, revealPartiesAt: "U2_CONFIRMATION", handoverPackage: "LISTED_DOCS_ONLY" } } });

  // F1 of A: four invoices typed next to their PDFs, confirmed, activated.
  const created = await createClaimCase(f.A.user.id, f.A.org.id, { debtor: { ...F1.debtor, email: "dluznik@u02.test" }, debtorKind: "BUSINESS" }, "sandbox");
  if (!created.ok) throw new Error(created.code);
  caseId = created.caseId;
  for (const inv of F1.invoices) {
    const added = await addClaimItem(f.A.user.id, caseId, inv, { name: `${inv.sourceId}.pdf`, type: "application/pdf", bytes: syntheticInvoicePdf(inv.sourceId) }, "sandbox");
    if (!added.ok) throw new Error(added.code);
    await confirmClaimItem(f.A.user.id, added.itemId, "sandbox");
  }
  const activated = await activateCase(f.A.user.id, caseId, "sandbox");
  if (!activated.ok) throw new Error(activated.code);

  // The working documents of SPRAVOVAT (U01 generates them; here the rows stand in for the clicks).
  const version = (docType: string) =>
    db.documentVersion.create({
      data: { caseId, docType, version: 1, authorUserId: f.A.user.id, authorRole: "OWNER", purpose: "test", visibility: "OWNER_ONLY", origin: "GENERATED", objectKey: `case/${caseId}/${docType}.pdf`, sha256: "0".repeat(64) },
      select: { id: true },
    });
  await version("reminder");
  const presuit = await version("presuit-draft");
  const lawsuit = await version("lawsuit-draft");

  // The attorney issues the pre-suit letter and has the lawsuit draft ordered.
  const user = await db.user.create({ data: { email: "advokat@u02.test", role: "ATTORNEY" } });
  attorneyId = user.id;
  const org = await db.organization.create({ data: { type: "COMPANY", legalName: "AK U02", countryCode: "CZ" } });
  await db.membership.create({ data: { userId: user.id, organizationId: org.id, role: "OWNER" } });
  await db.attorneyProfile.create({ data: { userId: user.id, cakNumber: "U02-1", firmName: org.legalName, status: "VERIFIED" } });
  const invoices = await db.documentVersion.findMany({ where: { caseId, docType: "invoice" }, select: { id: true } });
  const ordered = await orderLegalReview(f.A.user.id, caseId, { attorneyUserId: user.id, scope: "REVIEW_PRESUIT", docVersionIds: [...invoices.map((d) => d.id), presuit.id] }, "sandbox");
  if (!ordered.ok) throw new Error(ordered.code);
  orderId = ordered.orderId;
  await respondToOrder(user.id, orderId, { decision: "ACCEPT", conflictFree: true }, "sandbox");
  const issued = await issueDocument(user.id, orderId, { type: "application/pdf", bytes: syntheticInvoicePdf("U02-VYZVA") }, "sandbox");
  if (!issued.ok) throw new Error(issued.code);
  await db.case.update({ where: { id: caseId }, data: { manageStage: "LAWSUIT_DRAFTED" } });

  // VYMÁHAT: agency X proposes, A changes the terms (20,5 %, both scopes, the package), both agree, handover.
  await dealOnCase(db, caseId, f.A, f.X);
  const ch = await db.channel.findFirstOrThrow({ where: { offer: { caseId }, counterpartyOrgId: f.X.org.id }, select: { id: true, offerId: true } });
  offerId = ch.offerId;
  const p = await proposeTerms(
    f.A.user.id,
    f.A.org.id,
    ch.id,
    { commissionPct: "20.5", scope: "AMICABLE_PLUS_LEGAL", durationDays: 180, packageDocVersionIds: [...invoices.map((d) => d.id), issued.id, lawsuit.id] },
    "sandbox",
  );
  if (!p.ok) throw new Error(p.code);
  dealId = p.dealId;
  expect(await approveDeal(f.A.user.id, f.A.org.id, p.versionId, "sandbox")).toMatchObject({ ok: true });
  const agreed = await confirmDeal(f.X.user.id, f.X.org.id, p.versionId, "u02-agree", "sandbox");
  if (!agreed.ok) throw new Error(agreed.code);
  expect(await runHandover(f.X.user.id, f.X.org.id, dealId, "sandbox", new FakeBillingProvider())).toMatchObject({ ok: true, status: "DONE" });

  // The agency's timeline: a payment and a message to the debtor (rows as the services store them).
  const agency = await db.agency.findUniqueOrThrow({ where: { organizationId: f.X.org.id } });
  await db.payment.create({ data: { caseId, amount: "1000.00", currency: "CZK", method: "BANK_TRANSFER", status: "PENDING" } });
  await db.debtorCommunication.create({ data: { caseId, agencyId: agency.id, channel: "email", template: "payment_reminder", body: "…" } });

  // A legacy case awarded to X: lower-case scope, uploaded evidence, a generated document, its own timeline.
  const legacy = await db.case.create({
    data: { reference: "CZ-U02-L", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "800.00", currency: "CZK", origin: "LEGACY", manageStage: "LEGACY", status: "IN_COLLECTION" },
    select: { id: true },
  });
  legacyId = legacy.id;
  await db.award.create({ data: { caseId: legacyId, agencyId: agency.id, agreedFeePct: "20", scope: "amicable_plus_legal" } });
  await db.caseRight.create({ data: { caseId: legacyId, orgId: f.X.org.id, kind: "AGENCY_MANDATE" } });
  await db.evidence.create({ data: { caseId: legacyId, kind: "delivery", objectKey: `case/${legacyId}/evidence/d.pdf`, fileName: "dodaci-list.pdf", mimeType: "application/pdf", sha256: "0".repeat(64) } });
  await db.generatedDocument.create({ data: { caseId: legacyId, type: "AWARD_CONTRACT", templateId: "u02", language: "CS", objectKey: `case/${legacyId}/award.pdf`, sha256: "0".repeat(64), inputs: {} } });
  await db.payment.create({ data: { caseId: legacyId, amount: "200.00", currency: "CZK", method: "bank_transfer", status: "RECEIVED" } });
  await db.debtorCommunication.create({ data: { caseId: legacyId, agencyId: agency.id, channel: "email", template: "final_notice", body: "…" } });
});

const screens = () => [
  { name: "case card: overview", user: f.A.user.id, page: pages.overview, id: caseId },
  { name: "case card: documents", user: f.A.user.id, page: pages.documents, id: caseId },
  { name: "case card: attorney", user: f.A.user.id, page: pages.attorneyTab, id: caseId },
  { name: "deal", user: f.A.user.id, page: pages.deal, id: dealId },
  { name: "attorney order", user: attorneyId, page: pages.attorneyOrder, id: orderId },
  { name: "agency package", user: f.X.user.id, page: pages.agencyPackage, id: caseId },
  { name: "agency package (legacy)", user: f.X.user.id, page: pages.agencyPackage, id: legacyId },
  { name: "agency offer", user: f.X.user.id, page: pages.agencyListing, id: offerId },
];

describe("U02 human labels on the case card, the deal, the attorney order and the agency package", () => {
  it.each(["cs", "en"])("%s: no dictionary key, wizard key or enum in any of the screens", async (locale) => {
    for (const s of screens()) expectHuman(await render(s.user, s.page, locale, s.id), `${s.name} (${locale})`);
  });

  it("cs: no raw document type; invoices by number, never as versions", async () => {
    for (const s of screens()) {
      const t = text(await render(s.user, s.page, "cs", s.id));
      expect(RAW_DOC_TYPE.exec(t)?.[0], s.name).toBeUndefined();
      expect(t, s.name).not.toMatch(/Faktura · v\d/);
    }
    const documents = text(await render(f.A.user.id, pages.documents, "cs", caseId));
    for (const inv of F1.invoices) expect(documents).toContain(`Faktura č. ${inv.sourceId}`);
    expect(documents).toContain("Upomínka");
    const pkg = text(await render(f.X.user.id, pages.agencyPackage, "cs", caseId));
    for (const inv of F1.invoices) expect(pkg).toContain(`Faktura č. ${inv.sourceId}`);
  });

  it("cs: the agency package names payments, messages, evidence and documents in Czech", async () => {
    const pkg = text(await render(f.X.user.id, pages.agencyPackage, "cs", caseId));
    expect(pkg).toContain("Bankovní převod · Čeká");
    expect(pkg).toContain("E-mail · Upomínka platby");
    const legacy = text(await render(f.X.user.id, pages.agencyPackage, "cs", legacyId));
    for (const label of ["Mimosoudní i soudní vymáhání", "(Doklad o dodání)", "Smlouva o přidělení", "Bankovní převod · Přijato", "E-mail · Poslední výzva"]) expect(legacy).toContain(label);
  });

  it("cs: the commission reads 20,5 % with its Czech label and scope, never success fee or 20.50", async () => {
    for (const s of screens().filter((x) => ["deal", "agency package", "agency offer"].includes(x.name))) {
      const t = text(await render(s.user, s.page, "cs", s.id));
      expect(t, s.name).toContain("20,5 %");
      expect(t, s.name).not.toMatch(/20\.50?\s?%/);
      expect(t, s.name).not.toMatch(/success fee/i);
      expect(t, s.name).toContain("Mimosoudní i soudní vymáhání");
    }
  });
});
