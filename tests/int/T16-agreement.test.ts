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
    get: async (key: string) => {
      const o = bucket.get(key);
      if (!o) throw Object.assign(new Error("no such key"), { code: "NoSuchKey" });
      return o;
    },
  },
}));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { proposeTerms, approveDeal, confirmDeal } = await import("@/lib/services/deals");
const { runHandover, confirmPurchasePrice, uploadCompletionEvidence, verifyCompletion } = await import("@/lib/services/handover");
const { downloadDocumentVersion } = await import("@/lib/services/documents");
const { agencyWorkspaceAdmits } = await import("@/lib/services/agency-workspace");
const { logAction } = await import("@/lib/services/collection");
const { default: WorkspacePage } = await import("@/app/[locale]/agency/cases/[id]/page");
const { default: ListingPage } = await import("@/app/[locale]/agency/listings/[id]/page");
const { default: CasesPage } = await import("@/app/[locale]/agency/cases/page");
const { GET: getFile } = await import("@/app/api/files/[...key]/route");

const listing = async (userId: string, id: string) => {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
  return renderToStaticMarkup(await ListingPage({ params: Promise.resolve({ locale: "cs", id }), searchParams: Promise.resolve({}) } as never));
};
const workspace = async (userId: string, id: string) => {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
  return renderToStaticMarkup(await WorkspacePage({ params: Promise.resolve({ locale: "cs", id }) } as never));
};

let w: DealWorld;
let dealId: string;
let v1: string;

beforeAll(async () => {
  w = await dealWorld(db);
  const { f, channel } = w;
  const p = await proposeTerms(f.A.user.id, f.A.org.id, channel.B, { price: "250000", packageDocVersionIds: [w.doc1] }, "sandbox");
  if (!p.ok) throw new Error(p.code);
  dealId = p.dealId;
  v1 = p.versionId;
});

describe("T16 deal and exactly one fee", () => {
  it("refuses the final confirmation once the deal's offer expired or closed: nothing agreed", async () => {
    const { f, channel } = w;
    const p = await proposeTerms(f.A.user.id, f.A.org.id, channel.C, { price: "1000" }, "sandbox");
    if (!p.ok) throw new Error(p.code);
    expect(await approveDeal(f.A.user.id, f.A.org.id, p.versionId, "sandbox")).toMatchObject({ ok: true });
    await db.deal.update({ where: { id: p.dealId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await confirmDeal(f.C.user.id, f.C.org.id, p.versionId, "c-exp", "sandbox")).toEqual({ ok: false, code: "DEAL_CLOSED" });
    await db.deal.update({ where: { id: p.dealId }, data: { expiresAt: null } });
    await db.offer.update({ where: { id: w.offerId }, data: { status: "CLOSED", closedAt: new Date() } });
    expect(await confirmDeal(f.C.user.id, f.C.org.id, p.versionId, "c-closed", "sandbox")).toEqual({ ok: false, code: "DEAL_CLOSED" });
    await db.offer.update({ where: { id: w.offerId }, data: { status: "PUBLISHED", closedAt: null } });
    expect(await db.feeCharge.count()).toBe(0);
    expect(await db.approval.count({ where: { dealVersionId: p.versionId } })).toBe(1);
  });

  it("agrees V1 when A and B both approve it: one deal AGREED, two approvals, one 1 000 Kč fee for the owner, no right yet", async () => {
    const { f } = w;
    expect(await approveDeal(f.A.user.id, f.A.org.id, v1, "sandbox")).toEqual({ ok: true, status: "AWAITING_COUNTERPARTY" });
    const r = await confirmDeal(f.B.user.id, f.B.org.id, v1, "click-1", "sandbox");
    expect(r).toEqual({ ok: true, dealId, status: "AGREED", agreedVersionId: v1, feeChargeIds: [expect.any(String)] });

    expect(await db.deal.findUniqueOrThrow({ where: { id: dealId }, select: { status: true, agreedVersionId: true, agreedAt: true } })).toEqual({
      status: "AGREED",
      agreedVersionId: v1,
      agreedAt: expect.any(Date),
    });
    expect((await db.approval.findMany({ where: { dealVersionId: v1 }, select: { side: true }, orderBy: { side: "asc" } })).map((a) => a.side)).toEqual([
      "OWNER",
      "COUNTERPARTY",
    ]);
    const fees = await db.feeCharge.findMany({ select: { kind: true, dealId: true, payerOrgId: true, amount: true, currency: true } });
    expect(fees.map((c) => ({ ...c, amount: c.amount.toFixed(2) }))).toEqual([
      { kind: "TRANSACTION", dealId, payerOrgId: f.A.org.id, amount: "1000.00", currency: "CZK" },
    ]);
    expect((await db.case.findUniqueOrThrow({ where: { id: w.caseId } })).activeDealId).toBe(dealId);
    expect(await db.caseRight.count({ where: { caseId: w.caseId } })).toBe(0); // U3 is the handover (A18)
    const audit = await db.auditLog.findMany({ where: { action: "deal.agree", dealVersionId: v1 } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorId: f.B.user.id, actingForOrgId: f.B.org.id, identityVerificationId: expect.any(String), representationId: expect.any(String) });
  });

  it("sale (D03): the handover to B adds no fee; the owner becomes B only after support verifies the completion", async () => {
    const { f } = w;
    await db.config.upsert({
      where: { key_environment: { key: "d2", environment: "sandbox" } },
      update: {},
      create: { key: "d2", environment: "sandbox", status: "TEST", value: { bindingMoment: "SECOND_APPROVAL", feePaidBeforeU3: false, purchasePriceBeforeU3: true, contractSignature: "SANDBOX_QES", completionVerifiedBy: "SUPPORT" } },
    });
    const billing = new FakeBillingProvider();
    expect(await runHandover(f.A.user.id, f.A.org.id, dealId, "sandbox", billing)).toMatchObject({ status: "PENDING" });
    await confirmPurchasePrice(f.A.user.id, f.A.org.id, dealId, "sandbox", billing);
    await confirmPurchasePrice(f.B.user.id, f.B.org.id, dealId, "sandbox", billing);
    const up = await uploadCompletionEvidence(f.B.user.id, f.B.org.id, dealId, { type: "application/pdf", bytes: Buffer.from("%PDF-1.4") }, "sandbox");
    if (!up.ok) throw new Error(up.code);
    expect((await db.case.findUniqueOrThrow({ where: { id: w.caseId } })).ownerOrgId).toBe(f.A.org.id);

    expect(await verifyCompletion(f.S.user.id, dealId, up.id, "sandbox", billing)).toMatchObject({ status: "DONE" });
    expect((await db.case.findUniqueOrThrow({ where: { id: w.caseId } })).ownerOrgId).toBe(f.B.org.id);
    expect(await db.feeCharge.count({ where: { dealId } })).toBe(1);
    expect(billing.invoices.size).toBe(1);
  });

});

// C03: the agency side of T16. A COLLECT deal of A with the approved agency X: one deal agreed, one
// 1 000 Kč fee, the mandate contract generated from the agreed version and signed in the sandbox, and
// after the handover X's work screen opens on exactly the package.
describe("T16 agency: COLLECT handover", () => {
  let caseId: string;
  let dealId: string;
  let v2: string;
  let inPackage: string;
  let outside: string;

  beforeAll(async () => {
    const { f } = w;
    await db.config.upsert({
      where: { key_environment: { key: "d2", environment: "sandbox" } },
      update: {},
      create: { key: "d2", environment: "sandbox", status: "TEST", value: { bindingMoment: "SECOND_APPROVAL", feePaidBeforeU3: false, purchasePriceBeforeU3: true, contractSignature: "SANDBOX_QES", completionVerifiedBy: "SUPPORT" } },
    });
    caseId = (
      await db.case.create({
        data: { reference: "CZ-C03-1", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "5000.00", currency: "CZK", manageStage: "LAWSUIT_DRAFTED" },
        select: { id: true },
      })
    ).id;
    const doc = async (version: number) => {
      const objectKey = `cases/${caseId}/c03-v${version}.pdf`;
      bucket.set(objectKey, { content: Buffer.from(`pdf ${version}`), contentType: "application/pdf" });
      const row = await db.documentVersion.create({
        data: { caseId, docType: "INVOICE", version, authorUserId: f.A.user.id, authorRole: "OWNER", purpose: "test", visibility: "SHARED_REDACTED", origin: "REDACTED_FLATTENED", reviewedAt: new Date(), objectKey, sha256: "0".repeat(64) },
        select: { id: true },
      });
      return row.id;
    };
    inPackage = await doc(1);
    outside = await doc(2);

    await dealOnCase(db, caseId, f.A, f.X); // X proposes 20 %
    const ch = await db.channel.findFirstOrThrow({ where: { offer: { caseId }, counterpartyOrgId: f.X.org.id } });
    const p = await proposeTerms(f.A.user.id, f.A.org.id, ch.id, { commissionPct: "20", scope: "AMICABLE", durationDays: 90, packageDocVersionIds: [inPackage] }, "sandbox");
    if (!p.ok) throw new Error(p.code);
    v2 = p.versionId;
    expect(await approveDeal(f.A.user.id, f.A.org.id, v2, "sandbox")).toMatchObject({ ok: true });
    const agreed = await confirmDeal(f.X.user.id, f.X.org.id, v2, "c03-agree", "sandbox");
    if (!agreed.ok) throw new Error(agreed.code);
    dealId = agreed.dealId;
    expect(await runHandover(f.X.user.id, f.X.org.id, dealId, "sandbox", new FakeBillingProvider())).toMatchObject({ ok: true, status: "DONE" });
  });

  it("one agreed deal, one 1 000 Kč fee for the owner, the mandate right and AWARDED; no Award row", async () => {
    const { f } = w;
    expect(await db.deal.findMany({ where: { offer: { caseId }, agreedVersionId: { not: null } }, select: { id: true, status: true } })).toEqual([{ id: dealId, status: "HANDED_OVER" }]);
    const fees = await db.feeCharge.findMany({ where: { dealId }, select: { payerOrgId: true, amount: true, currency: true } });
    expect(fees.map((c) => ({ ...c, amount: c.amount.toFixed(2) }))).toEqual([{ payerOrgId: f.A.org.id, amount: "1000.00", currency: "CZK" }]);
    expect(await db.caseRight.findMany({ where: { caseId, kind: "AGENCY_MANDATE" }, select: { orgId: true, sourceDealId: true, revokedAt: true } })).toEqual([
      { orgId: f.X.org.id, sourceDealId: dealId, revokedAt: null },
    ]);
    expect((await db.case.findUniqueOrThrow({ where: { id: caseId } })).collectionStatus).toBe("AWARDED");
    expect(await db.award.count({ where: { caseId } })).toBe(0);
  });

  it("the mandate contract is generated from the agreed version and signed by both approvers in the sandbox", async () => {
    const { f } = w;
    const docs = await db.generatedDocument.findMany({ where: { caseId, type: "AGENCY_MANDATE" } });
    expect(docs).toHaveLength(1);
    expect(docs[0].inputs).toMatchObject({ dealVersionId: v2 });
    const html = bucket.get(docs[0].objectKey)!.content.toString("utf8");
    for (const text of ["CZ-C03-1", f.A.org.legalName, f.X.org.legalName, "20.00 %"]) expect(html).toContain(text);

    const request = await db.signatureRequest.findFirstOrThrow({ where: { documentId: docs[0].id }, include: { signatures: true } });
    expect(request.status).toBe("SIGNED");
    expect(request.signatures.map((s) => [s.signerRole, s.signerUserId, s.status]).sort()).toEqual([
      ["agency", f.X.user.id, "SIGNED"],
      ["creditor", f.A.user.id, "SIGNED"],
      ["platform", null, "SIGNED"],
    ]);
    const h = await db.handover.findUniqueOrThrow({ where: { dealId } });
    expect((h.steps as { key: string; ref?: object }[]).find((s) => s.key === "CONTRACT")?.ref).toEqual({
      method: "SANDBOX_QES",
      dealVersionId: v2,
      generatedDocumentId: docs[0].id,
      signatureRequestId: request.id,
    });
  });

  it("X reads exactly the package: the listed version opens, the other version of the case does not, nor for Y", async () => {
    const { f } = w;
    expect(await downloadDocumentVersion(f.X.user.id, inPackage, "sandbox")).toMatchObject({ ok: true });
    expect(await downloadDocumentVersion(f.X.user.id, outside, "sandbox")).toMatchObject({ ok: false });
    expect(await downloadDocumentVersion(f.Y.user.id, inPackage, "sandbox")).toMatchObject({ ok: false });
  });

  it("the work screen /agency/cases/[id] admits by the right: X sees the package, Y gets nothing", async () => {
    const { f } = w;
    expect(await agencyWorkspaceAdmits(f.X.user.id, caseId)).toBe(true);
    expect(await agencyWorkspaceAdmits(f.Y.user.id, caseId)).toBe(false);
    const html = await workspace(f.X.user.id, caseId);
    expect(html).toContain(`/api/doc/${inPackage}`);
    expect(html).not.toContain(outside);
    // After the handover (U3) the agency sees the debtor (U05; before U3 see tests/int/U05-agency.test.ts).
    for (const shown of [f.D.name, "d@fixtures.test"]) expect(html).toContain(shown);
    sessionCookie = (await db.session.create({ data: { userId: f.X.user.id, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
    const list = renderToStaticMarkup(await CasesPage({ params: Promise.resolve({ locale: "cs" }) } as never));
    expect(list).toContain(`/cs/agency/cases/${caseId}`);
    expect(list).toContain(f.D.name);
    await expect(workspace(f.Y.user.id, caseId)).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
  });

  it("the start of collection and the agency's first step share one transaction with their audit rows", async () => {
    const { f } = w;
    const x = await db.agency.findUniqueOrThrow({ where: { organizationId: f.X.org.id } });
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION c03_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'forced'; END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(`CREATE TRIGGER c03_fail BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION c03_fail()`);
    try {
      await expect(logAction({ caseId, agencyId: x.id, type: "call", outcome: "x" }, "sandbox")).rejects.toThrow();
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER c03_fail ON "AuditLog"`);
    }
    expect((await db.case.findUniqueOrThrow({ where: { id: caseId } })).collectionStatus).toBe("AWARDED");
    expect(await db.collectionAction.count({ where: { caseId } })).toBe(0);
    expect(await db.caseEvent.count({ where: { caseId, toState: "IN_COLLECTION" } })).toBe(0);
  });

  it("the existing collection flow runs on the right: X logs an action (AWARDED → IN_COLLECTION), Y is refused", async () => {
    const { f } = w;
    const x = await db.agency.findUniqueOrThrow({ where: { organizationId: f.X.org.id } });
    const y = await db.agency.findUniqueOrThrow({ where: { organizationId: f.Y.org.id } });
    await expect(logAction({ caseId, agencyId: y.id, type: "note", outcome: "x" }, "sandbox")).rejects.toThrow();
    await logAction({ caseId, agencyId: x.id, type: "call", outcome: "debtor reached" }, "sandbox");
    expect(await db.collectionAction.count({ where: { caseId, agencyId: x.id } })).toBe(1);
    expect((await db.case.findUniqueOrThrow({ where: { id: caseId } })).collectionStatus).toBe("IN_COLLECTION");
    const rows = await db.auditLog.findMany({ where: { action: { in: ["collection.started", "collection.action_logged"] } }, select: { action: true, entityId: true, environment: true } });
    expect(rows.map((r) => r.action).sort()).toEqual(["collection.action_logged", "collection.started"]);
    expect(rows.find((r) => r.action === "collection.started")).toMatchObject({ entityId: caseId, environment: "sandbox" });
  });

  it("/api/files admits an agency by the right, never by Award, and only on legacy cases", async () => {
    const { f } = w;
    const x = await db.agency.findUniqueOrThrow({ where: { organizationId: f.X.org.id } });
    const file = async (key: string) => {
      sessionCookie = (await db.session.create({ data: { userId: f.X.user.id, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
      return (await getFile(new Request(`http://localhost/api/files/${key}`), { params: Promise.resolve({ key: key.split("/") }) } as never)).status;
    };
    // A deal-handed case: the right opens only the package (/api/doc), not the case's raw files.
    const raw = `case/${caseId}/versions/outside.pdf`;
    bucket.set(raw, { content: Buffer.from("raw"), contentType: "application/pdf" });
    expect(await file(raw)).toBe(403);

    // Legacy: an Award without a right opens nothing; the right opens the file until it is revoked.
    const legacy = await db.case.create({
      data: { reference: "CZ-C03-L", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "800.00", currency: "CZK", origin: "LEGACY", manageStage: "LEGACY", status: "IN_COLLECTION" },
      select: { id: true },
    });
    const key = `case/${legacy.id}/evidence/f.pdf`;
    bucket.set(key, { content: Buffer.from("legacy"), contentType: "application/pdf" });
    await db.award.create({ data: { caseId: legacy.id, agencyId: x.id, agreedFeePct: "20", scope: "AMICABLE" } });
    expect(await file(key)).toBe(403);
    const right = await db.caseRight.create({ data: { caseId: legacy.id, orgId: f.X.org.id, kind: "AGENCY_MANDATE" } });
    expect(await file(key)).toBe(200);
    await db.caseRight.update({ where: { id: right.id }, data: { revokedAt: new Date() } });
    expect(await file(key)).toBe(403);
  });

  it("the agency's offer page: the final confirmation once A approved, then the handover status", async () => {
    const { f } = w;
    const fresh = await db.case.create({
      data: { reference: "CZ-C03-2", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "800.00", currency: "CZK", manageStage: "LAWSUIT_DRAFTED" },
      select: { id: true },
    });
    const version = await dealOnCase(db, fresh.id, f.A, f.X);
    const offer = await db.offer.findFirstOrThrow({ where: { caseId: fresh.id, type: "COLLECT" } });
    expect(await listing(f.X.user.id, offer.id)).toContain('data-completes="no"');
    expect(await approveDeal(f.A.user.id, f.A.org.id, version, "sandbox")).toMatchObject({ ok: true });
    const html = await listing(f.X.user.id, offer.id);
    expect(html).toContain('data-completes="yes"');
    expect(html).toContain(`value="${version}"`);
    const agreed = await confirmDeal(f.X.user.id, f.X.org.id, version, "c03-page", "sandbox");
    if (!agreed.ok) throw new Error(agreed.code);
    await runHandover(f.X.user.id, f.X.org.id, agreed.dealId, "sandbox", new FakeBillingProvider());
    expect(await listing(f.X.user.id, offer.id)).toContain('data-handover="DONE"');
  });
});
