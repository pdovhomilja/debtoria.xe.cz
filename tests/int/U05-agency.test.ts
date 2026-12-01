import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { renderToStaticMarkup } from "react-dom/server";
import { FakeBillingProvider } from "@/lib/providers/fakes/billing";
import { dealOnCase, dealWorld, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
// MinIO is the outside boundary: an in-memory bucket stands in for it (the mandate contract, the package files).
const bucket = vi.hoisted(() => new Map<string, { content: Buffer; contentType: string }>());
vi.mock("@/lib/providers/storage", () => ({
  storage: {
    put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }),
    get: async (key: string) => bucket.get(key)!,
  },
}));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { proposeTerms, approveDeal } = await import("@/lib/services/deals");
const { runHandover } = await import("@/lib/services/handover");
const { default: DashboardPage } = await import("@/app/[locale]/agency/page");
const { default: CasesPage } = await import("@/app/[locale]/agency/cases/page");
const { default: WorkspacePage } = await import("@/app/[locale]/agency/cases/[id]/page");
const { default: ListingPage } = await import("@/app/[locale]/agency/listings/[id]/page");
const { GET: getDoc } = await import("@/app/api/doc/[id]/route");

const D2 = { bindingMoment: "SECOND_APPROVAL", feePaidBeforeU3: false, purchasePriceBeforeU3: true, contractSignature: "SANDBOX_QES", completionVerifiedBy: "SUPPORT" };
// What identifies the debtor and the creditor: none of it reaches the agency before U3 (the creditor's
// legal name alone may show on the final-approval screen, spec §7).
const DEBTOR = { vatId: "CZ99887766", phone: "+420777000111", address: { street: "Sentinelova 7", city: "Brno", zip: "60200" } };
const CREDITOR_REGISTRY_ID = "12345678";

const signIn = async (userId: string) => {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
};
const html = async (userId: string, page: () => Promise<React.ReactElement>) => {
  await signIn(userId);
  return renderToStaticMarkup(await page());
};
const docAs = async (userId: string, id: string) => {
  await signIn(userId);
  return (await getDoc(new Request(`https://app.test/api/doc/${id}`), { params: Promise.resolve({ id }) })).status;
};

let w: DealWorld;
let n = 0;
let secondCaseId: string;
let packageDocs: string[];
let offerId: string;
let versionId: string;
let dealId: string;

// A document version of the case as the owner, the attorney (issued) or the generator stored it.
async function version(caseId: string, docType: string, visibility: "ATTORNEY" | "OWNER_ONLY", authorRole: string) {
  const objectKey = `case/${caseId}/versions/${docType}.pdf`;
  bucket.set(objectKey, { content: Buffer.from(`%PDF-1.4 ${docType}`), contentType: "application/pdf" });
  const v = await db.documentVersion.create({
    data: { caseId, docType, version: 1, authorUserId: w.f.A.user.id, authorRole, purpose: "test", visibility, origin: "UPLOADED", objectKey, sha256: "0".repeat(64) },
    select: { id: true },
  });
  return v.id;
}

// The COLLECT deal of A with X on a case: A proposes with the package and approves, X has the last word.
async function agreeWithX(caseId: string, pkg: string[]) {
  const { f } = w;
  const first = await dealOnCase(db, caseId, f.A, f.X);
  const d = await db.dealVersion.findUniqueOrThrow({ where: { id: first }, select: { deal: { select: { id: true, offerId: true } } } });
  const ch = await db.channel.findUniqueOrThrow({ where: { offerId_counterpartyOrgId: { offerId: d.deal.offerId, counterpartyOrgId: f.X.org.id } } });
  const p = await proposeTerms(f.A.user.id, f.A.org.id, ch.id, { commissionPct: "20", packageDocVersionIds: pkg }, "sandbox");
  if (!p.ok) throw new Error(p.code);
  expect(await approveDeal(f.A.user.id, f.A.org.id, p.versionId, "sandbox")).toMatchObject({ ok: true });
  return { dealId: d.deal.id, offerId: d.deal.offerId, versionId: p.versionId };
}

async function handOver(deal: { dealId: string; versionId: string }) {
  const { f } = w;
  expect(await approveDeal(f.X.user.id, f.X.org.id, deal.versionId, "sandbox", `u05-${++n}`)).toMatchObject({ ok: true, status: "AGREED" });
  expect(await runHandover(f.A.user.id, f.A.org.id, deal.dealId, "sandbox", new FakeBillingProvider())).toMatchObject({ ok: true, status: "DONE" });
}

beforeAll(async () => {
  w = await dealWorld(db);
  const { f, caseId } = w;
  await db.config.create({ data: { key: "d2", environment: "sandbox", status: "TEST", value: D2 } });
  await db.caseRight.create({ data: { caseId, orgId: f.A.org.id, kind: "OWNER" } });
  await db.debtor.update({ where: { id: f.D.id }, data: DEBTOR });
  await db.organization.update({ where: { id: f.A.org.id }, data: { registryId: CREDITOR_REGISTRY_ID } });
  const doc1 = await db.documentVersion.findUniqueOrThrow({ where: { id: w.doc1 }, select: { objectKey: true } });
  bucket.set(doc1.objectKey, { content: Buffer.from("%PDF-1.4 faktura"), contentType: "application/pdf" });
  // The package offered in the walk: an invoice, the issued pre-suit letter and the lawsuit working draft.
  packageDocs = [w.doc1, await version(caseId, "presuit-issued", "ATTORNEY", "ATTORNEY"), await version(caseId, "lawsuit-draft", "OWNER_ONLY", "OWNER")];
  ({ dealId, offerId, versionId } = await agreeWithX(caseId, packageDocs));

  const second = await db.case.create({
    data: { reference: "CZ-U05-2", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "5000.00", currency: "CZK", manageStage: "LAWSUIT_DRAFTED" },
    select: { id: true },
  });
  secondCaseId = second.id;
  await db.caseRight.create({ data: { caseId: secondCaseId, orgId: f.A.org.id, kind: "OWNER" } });
});

describe("U05 agency side", () => {
  it("before U3: the approval screen shows the fee X confirms and no debtor or creditor identifier", async () => {
    const { f } = w;
    const page = await html(f.X.user.id, () => ListingPage({ params: Promise.resolve({ locale: "cs", id: offerId }), searchParams: Promise.resolve({}) } as never));
    expect(page).toContain('data-completes="yes"');
    const fee = page.match(/data-field="payers"[\s\S]*?<\/dd>/)?.[0].replace(/\s/g, " ");
    expect(fee).toContain("1 000,00 Kč");
    for (const leak of [f.D.name, "d@fixtures.test", DEBTOR.vatId, DEBTOR.phone, DEBTOR.address.street, CREDITOR_REGISTRY_ID]) expect(page).not.toContain(leak);
    // No right yet: the work screen does not open and the package does not download.
    await expect(html(f.X.user.id, () => WorkspacePage({ params: Promise.resolve({ locale: "cs", id: w.caseId }) } as never))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
    for (const id of packageDocs) expect(await docAs(f.X.user.id, id)).toBe(403);
  });

  it("after U3: X opens every package document through /api/doc, Y gets 403", async () => {
    const { f } = w;
    await handOver({ dealId, versionId });
    const page = await html(f.X.user.id, () => WorkspacePage({ params: Promise.resolve({ locale: "cs", id: w.caseId }) } as never));
    for (const id of packageDocs) {
      expect(page).toContain(`href="/api/doc/${id}"`);
      expect(await docAs(f.X.user.id, id)).toBe(200);
      expect(await docAs(f.Y.user.id, id)).toBe(403);
    }
  });

  it("after U3: the work screen shows the debtor package and the creditor's legal identity", async () => {
    const { f } = w;
    const page = (await html(f.X.user.id, () => WorkspacePage({ params: Promise.resolve({ locale: "cs", id: w.caseId }) } as never))).replace(/\s/g, " ");
    for (const shown of [f.D.name, "d@fixtures.test", DEBTOR.vatId, DEBTOR.phone, "Sentinelova 7, 60200 Brno", f.A.org.legalName, CREDITOR_REGISTRY_ID]) expect(page).toContain(shown);
    const list = await html(f.X.user.id, () => CasesPage({ params: Promise.resolve({ locale: "cs" }) } as never));
    expect(list).toContain(f.D.name);
  });

  it("X with two mandates sees 2 on the dashboard and both cases listed, as on /agency/cases", async () => {
    const { f } = w;
    await handOver(await agreeWithX(secondCaseId, []));
    const page = await html(f.X.user.id, () => DashboardPage({ params: Promise.resolve({ locale: "cs" }) } as never));
    expect(page.match(/data-stat="activeCases"[^>]*>(\d+)</)?.[1]).toBe("2");
    for (const id of [w.caseId, secondCaseId]) expect(page).toContain(`/cs/agency/cases/${id}`);
    const y = await html(f.Y.user.id, () => DashboardPage({ params: Promise.resolve({ locale: "cs" }) } as never));
    expect(y.match(/data-stat="activeCases"[^>]*>(\d+)</)?.[1]).toBe("0");
  });
});
