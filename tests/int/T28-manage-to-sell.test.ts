import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { F1, syntheticInvoicePdf } from "@/prisma/f1";
import { seedPriceList } from "@/prisma/price-list";
import { createFixtures, type Fixtures } from "./fixtures";

// T28 (D01): "Prodat" on the case card. MinIO is the outside boundary: an in-memory bucket stands in.
const bucket = vi.hoisted(() => new Map<string, { content: Buffer; contentType: string }>());
vi.mock("@/lib/providers/storage", () => ({
  storage: {
    put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }),
    get: async (key: string) => bucket.get(key)!,
  },
}));
vi.mock("@/lib/env", () => ({ env: { APP_ENV: "sandbox", APP_URL: "https://debtoria.test" } }));
vi.mock("server-only", () => ({}));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { createClaimCase, addClaimItem, confirmClaimItem, activateCase } = await import("@/lib/services/claims");
const { recordPayment, readBalance } = await import("@/lib/services/debtor-payments");
const { downloadDocumentVersion } = await import("@/lib/services/documents");
const { readCaseCard } = await import("@/lib/services/case-read");
const { publishOffer, readOffer, listOffers } = await import("@/lib/services/offers");
const { sellAction, highlightAction } = await import("@/app/[locale]/(panel)/panel/prodat/nabizim/actions");
const { default: CaseOverviewPage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/page");
const { default: OwnOffersPage } = await import("@/app/[locale]/(panel)/panel/prodat/nabizim/page");
const { default: OwnOfferPage } = await import("@/app/[locale]/(panel)/panel/prodat/nabizim/[offerId]/page");

async function signIn(userId: string) {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 60_000), mfaVerifiedAt: new Date() } })).id;
}

let f: Fixtures;
let caseId: string;
let invoiceVersionId: string;
let offerId: string;
let sentinels: string[];

// Every table that holds the case's data and history: hashed whole, so any change shows.
const CASE_TABLES = ["Case", "ClaimItem", "Payment", "DocumentVersion", "CaseRight", "CaseSlot"];
async function caseState() {
  const out: Record<string, string> = {};
  for (const t of CASE_TABLES) {
    const [row] = await db.$queryRawUnsafe<{ h: string | null }[]>(`SELECT md5(string_agg(t::text, '|' ORDER BY t::text)) AS h FROM "${t}" t`);
    out[t] = row.h ?? "";
  }
  return out;
}

beforeAll(async () => {
  f = await createFixtures(db);
  await db.config.createMany({
    data: [
      { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } },
      { key: "d6", environment: "sandbox", status: "TEST", value: { graceDays: 7, listingAd: { price: "290.00", currency: "CZK", vatPct: "21.00" } } },
    ],
  });
  await seedPriceList(db);
  // F1: four invoices of 100 000 Kč (the first with its original PDF), activated by A, then 50 000 Kč paid.
  const created = await createClaimCase(f.A.user.id, f.A.org.id, { debtor: F1.debtor, debtorKind: F1.debtorKind }, "sandbox");
  if (!created.ok) throw new Error(created.code);
  caseId = created.caseId;
  for (const [i, inv] of F1.invoices.entries()) {
    const file = i === 0 ? { name: `${inv.sourceId}.pdf`, type: "application/pdf", bytes: syntheticInvoicePdf(inv.sourceId) } : null;
    const added = await addClaimItem(f.A.user.id, caseId, inv, file, "sandbox");
    if (!added.ok) throw new Error(added.code);
    await confirmClaimItem(f.A.user.id, added.itemId, "sandbox");
  }
  const activated = await activateCase(f.A.user.id, caseId, "sandbox");
  if (!activated.ok) throw new Error(activated.code);
  await recordPayment(f.A.user.id, caseId, { paidOn: "2026-11-20", amount: "50000.00", externalRef: "VS-T28" }, "sandbox");
  invoiceVersionId = (await db.documentVersion.findFirstOrThrow({ where: { caseId, docType: "invoice" } })).id;
  const kase = await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { reference: true } });
  sentinels = [F1.debtor.name, F1.debtor.vatId, f.A.org.legalName, f.A.user.email, F1.invoices[0].sourceId, `${F1.invoices[0].sourceId}.pdf`, kase.reference, caseId, invoiceVersionId];
});

const leaks = (text: string) => sentinels.filter((s) => text.includes(s));

describe("T28 Manage → Sell", () => {
  it("unverified A → IDENTITY_REQUIRED, no offer (T02 seller)", async () => {
    const own = await createClaimCase(f.A_unverified.user.id, f.A_unverified.org.id, { debtor: F1.debtor, debtorKind: F1.debtorKind }, "sandbox");
    if (!own.ok) throw new Error(own.code);
    expect(await publishOffer(f.A_unverified.user.id, own.caseId, "SELL", "sandbox", { evidenceLevel: "TITLE" })).toEqual({ ok: false, code: "IDENTITY_REQUIRED" });
    expect(await db.offer.count()).toBe(0);
  });

  it("verified A: 'Prodat' on the card publishes a SELL offer of F1 with the chosen label; balance and history unchanged, no new case", async () => {
    await signIn(f.A.user.id);
    const card = renderToStaticMarkup(await CaseOverviewPage({ params: Promise.resolve({ locale: "cs", id: caseId }), searchParams: Promise.resolve({}) }));
    expect(card).toContain("Prodat");
    expect(card).toContain("přiznaná titulem");

    const before = await caseState();
    const cases = await db.case.count();
    const balanceBefore = await readBalance(f.A.user.id, caseId);
    const fd = new FormData();
    fd.set("locale", "cs");
    fd.set("caseId", caseId);
    fd.set("evidenceLevel", "TITLE");
    const redirected = await sellAction(fd).catch((e: { digest?: string }) => e.digest ?? "");

    const offer = await db.offer.findFirstOrThrow({ where: { type: "SELL", status: "PUBLISHED" } });
    offerId = offer.id;
    expect(offer.caseId).toBe(caseId);
    expect(offer.evidenceLevel).toBe("TITLE");
    expect(redirected).toContain(`/cs/panel/prodat/nabizim/${offerId}`);
    expect(await db.case.count()).toBe(cases);
    expect(await caseState()).toEqual(before);
    expect(await readBalance(f.A.user.id, caseId)).toEqual(balanceBefore);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "offer.publishSell", entityId: offerId } });
    expect(audit).toMatchObject({ actorId: f.A.user.id, actingForOrgId: f.A.org.id, metadata: { evidenceLevel: "TITLE" } });
  });

  it("Nabízím lists A's offer with its label; buyer B sees the U0 summary only and cannot reach the originals or the card", async () => {
    await signIn(f.A.user.id);
    const own = renderToStaticMarkup(await OwnOffersPage({ params: Promise.resolve({ locale: "cs" }) } as never));
    expect(own).toContain(`data-offer-id="${offerId}"`);
    expect(own).toContain("přiznaná titulem");

    const list = await listOffers(f.B.user.id, f.B.org.id, "SELL", "sandbox");
    const read = await readOffer(f.B.user.id, f.B.org.id, offerId, "sandbox");
    if (!list.ok || !read.ok) throw new Error("B cannot see the offer");
    expect(list.offers.map((o) => o.id)).toEqual([offerId]);
    expect(read.offer).toMatchObject({ own: false, summary: { evidenceLevel: "TITLE", amountBand: ">250k" } });
    expect(leaks(JSON.stringify([list, read]))).toEqual([]);
    await signIn(f.B.user.id);
    expect(renderToStaticMarkup(await OwnOffersPage({ params: Promise.resolve({ locale: "cs" }) } as never))).not.toContain(offerId);

    expect(await downloadDocumentVersion(f.B.user.id, invoiceVersionId, "sandbox")).toMatchObject({ ok: false });
    expect(await readCaseCard(f.B.user.id, caseId)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await db.caseRight.count({ where: { orgId: f.B.org.id } })).toBe(0);
    expect(await db.accessGrant.count()).toBe(0);
  });

  it("a label the case cannot carry is refused: 'doložená smlouvou' without any document → EVIDENCE_LEVEL, no offer", async () => {
    const bare = await createClaimCase(f.A.user.id, f.A.org.id, { debtor: F1.debtor, debtorKind: F1.debtorKind }, "sandbox");
    if (!bare.ok) throw new Error(bare.code);
    expect(await publishOffer(f.A.user.id, bare.caseId, "SELL", "sandbox", { evidenceLevel: "DOCUMENTED" })).toEqual({ ok: false, code: "EVIDENCE_LEVEL" });
    expect(await db.offer.count({ where: { caseId: bare.caseId } })).toBe(0);
  });

  it("the offer page shows the ad price first; 'Zvýraznit' from the page orders one ad, then the page shows it highlighted (T21 ad)", async () => {
    await signIn(f.A.user.id);
    const page = () => OwnOfferPage({ params: Promise.resolve({ locale: "cs", offerId }), searchParams: Promise.resolve({}) } as never).then(renderToStaticMarkup);
    const before = await page();
    expect(before.replace(/\s/g, " ")).toContain("Cena: 290.00 CZK bez DPH (DPH 21.00 %)");
    expect(before).toContain("Objednat zvýraznění");
    expect(await db.feeCharge.count()).toBe(0);

    const key = /name="idempotencyKey" value="([^"]+)"/.exec(before)?.[1] ?? /value="([^"]+)" name="idempotencyKey"/.exec(before)?.[1];
    expect(key).toBeTruthy();
    const fd = new FormData();
    fd.set("locale", "cs");
    fd.set("offerId", offerId);
    fd.set("idempotencyKey", key!);
    for (let i = 0; i < 2; i++) {
      const redirected = await highlightAction(fd).catch((e: { digest?: string }) => e.digest ?? "");
      expect(redirected).toContain(`/cs/panel/prodat/nabizim/${offerId}?result=ORDERED`);
    }
    expect(await db.order.count({ where: { kind: "LISTING_AD", ref: offerId } })).toBe(1);
    expect(await db.feeCharge.count({ where: { kind: "LISTING_AD" } })).toBe(1);
    const after = await page();
    expect(after).toContain("Nabídka je zvýrazněná.");
    expect(after).not.toContain("Objednat zvýraznění");

    await signIn(f.B.user.id);
    await expect(page()).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
  });
});
