import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { FakeBillingProvider } from "@/lib/providers/fakes/billing";
import { dealOnCase, dealWorld, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
// MinIO is the outside boundary: an in-memory bucket stands in for it (contracts, package, evidence).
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

const { proposeTerms, approveDeal, confirmDeal, withdrawDeal } = await import("@/lib/services/deals");
const { runHandover, confirmPurchasePrice, uploadCompletionEvidence, verifyCompletion } = await import("@/lib/services/handover");
const { logAction } = await import("@/lib/services/collection");
const { recordPayment } = await import("@/lib/services/debtor-payments");
const { agreeMandateTermination, decideMandateTermination } = await import("@/lib/services/commitments");
const { GET: getDoc } = await import("@/app/api/doc/[id]/route");

const D2 = { bindingMoment: "SECOND_APPROVAL", feePaidBeforeU3: false, purchasePriceBeforeU3: true, contractSignature: "SANDBOX_QES", completionVerifiedBy: "SUPPORT" };
const billing = new FakeBillingProvider();

let w: DealWorld;
let n = 0;
let collectDealId: string;
let agencyId: string;
let sellDealId: string;

const docAs = async (userId: string, id: string) => {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
  return (await getDoc(new Request(`https://app.test/api/doc/${id}`), { params: Promise.resolve({ id }) })).status;
};
const payment = (caseId: string, userId: string) =>
  recordPayment(userId, caseId, { paidOn: "2026-11-01", amount: "100.00", externalRef: `t29-${++n}` }, "sandbox");
const liveRights = (caseId: string) =>
  db.caseRight.findMany({ where: { caseId, revokedAt: null }, select: { orgId: true, kind: true } }).then((r) => r.map((x) => [x.orgId, x.kind]).sort());

// A COLLECT deal of A with agency X on the case, agreed and handed over: X holds the AGENCY_MANDATE.
async function handToX(caseId: string, packageDocVersionIds: string[] = []) {
  const { f } = w;
  const first = await dealOnCase(db, caseId, f.A, f.X);
  const { dealId } = await db.dealVersion.findUniqueOrThrow({ where: { id: first }, select: { dealId: true } });
  const deal = await db.deal.findUniqueOrThrow({ where: { id: dealId }, select: { offerId: true } });
  const ch = await db.channel.findUniqueOrThrow({ where: { offerId_counterpartyOrgId: { offerId: deal.offerId, counterpartyOrgId: f.X.org.id } } });
  const p = await proposeTerms(f.A.user.id, f.A.org.id, ch.id, { commissionPct: "20", packageDocVersionIds }, "sandbox");
  if (!p.ok) throw new Error(p.code);
  expect(await approveDeal(f.X.user.id, f.X.org.id, p.versionId, "sandbox")).toMatchObject({ ok: true });
  expect(await confirmDeal(f.A.user.id, f.A.org.id, p.versionId, `t29-collect-${++n}`, "sandbox")).toMatchObject({ ok: true, status: "AGREED" });
  expect(await runHandover(f.A.user.id, f.A.org.id, dealId, "sandbox", billing)).toMatchObject({ ok: true, status: "DONE" });
  return dealId;
}

beforeAll(async () => {
  w = await dealWorld(db);
  const { f, caseId } = w;
  await db.config.create({ data: { key: "d2", environment: "sandbox", status: "TEST", value: D2 } });
  await db.caseRight.create({ data: { caseId, orgId: f.A.org.id, kind: "OWNER" } });
  const doc = await db.documentVersion.findUniqueOrThrow({ where: { id: w.doc1 }, select: { objectKey: true } });
  bucket.set(doc.objectKey, { content: Buffer.from("%PDF-1.4 faktura"), contentType: "application/pdf" });
  agencyId = (await db.agency.findUniqueOrThrow({ where: { organizationId: f.X.org.id }, select: { id: true } })).id;
  collectDealId = await handToX(caseId, [w.doc1]);
});

describe("T29 sale during collection (C05)", () => {
  it("F1 handed to X: X works the case and reads its package", async () => {
    const { f, caseId } = w;
    expect(await liveRights(caseId)).toEqual([[f.A.org.id, "OWNER"], [f.X.org.id, "AGENCY_MANDATE"]].sort());
    await expect(logAction({ caseId, agencyId, type: "call", outcome: "dlužník zastižen" }, "sandbox")).resolves.toMatchObject({ caseId });
    expect(await payment(caseId, f.X.user.id)).toMatchObject({ ok: true });
    expect(await docAs(f.X.user.id, w.doc1)).toBe(200);
  });

  it("the sale to B can be negotiated, but A's final confirmation is refused: ACTIVE_COMMITMENT, 0 FeeCharge, X keeps its right", async () => {
    const { f, caseId, channel } = w;
    const p = await proposeTerms(f.A.user.id, f.A.org.id, channel.B, { price: "250000" }, "sandbox");
    if (!p.ok) throw new Error(p.code);
    sellDealId = p.dealId;
    expect(await approveDeal(f.B.user.id, f.B.org.id, p.versionId, "sandbox")).toMatchObject({ ok: true, status: "AWAITING_COUNTERPARTY" });
    const fees = await db.feeCharge.count();

    // The button path (approveDeal routes the final step to confirmDeal) and a direct confirmation.
    expect(await approveDeal(f.A.user.id, f.A.org.id, p.versionId, "sandbox")).toEqual({ ok: false, code: "ACTIVE_COMMITMENT" });
    expect(await confirmDeal(f.A.user.id, f.A.org.id, p.versionId, "t29-sell-1", "sandbox")).toEqual({ ok: false, code: "ACTIVE_COMMITMENT" });

    expect(await db.feeCharge.count()).toBe(fees);
    expect(await db.feeCharge.count({ where: { dealId: sellDealId } })).toBe(0);
    expect(await db.deal.findUniqueOrThrow({ where: { id: sellDealId }, select: { status: true } })).toEqual({ status: "AWAITING_COUNTERPARTY" });
    expect(await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { activeDealId: true, ownerOrgId: true } })).toEqual({ activeDealId: collectDealId, ownerOrgId: f.A.org.id });
    expect(await liveRights(caseId)).toEqual([[f.A.org.id, "OWNER"], [f.X.org.id, "AGENCY_MANDATE"]].sort());
    expect(await payment(caseId, f.X.user.id)).toMatchObject({ ok: true });
  });

  it("termination agreed in the agency channel: one side's confirmation changes nothing; outsiders and workers cannot confirm", async () => {
    const { f, caseId } = w;
    const right = await db.caseRight.findFirstOrThrow({ where: { caseId, kind: "AGENCY_MANDATE" } });
    expect(await agreeMandateTermination(f.A_w.user.id, f.A.org.id, right.id, "sandbox")).toMatchObject({ ok: false });
    expect(await agreeMandateTermination(f.C.user.id, f.C.org.id, right.id, "sandbox")).toMatchObject({ ok: false });
    expect(await agreeMandateTermination(f.Y.user.id, f.Y.org.id, right.id, "sandbox")).toMatchObject({ ok: false });

    expect(await agreeMandateTermination(f.X.user.id, f.X.org.id, right.id, "sandbox")).toEqual({ ok: true, status: "PENDING" });
    // A replay by X keeps one confirmation and still waits for A.
    expect(await agreeMandateTermination(f.X.user.id, f.X.org.id, right.id, "sandbox")).toEqual({ ok: true, status: "PENDING" });
    expect(await liveRights(caseId)).toEqual([[f.A.org.id, "OWNER"], [f.X.org.id, "AGENCY_MANDATE"]].sort());
    expect(await approveDeal(f.A.user.id, f.A.org.id, (await db.deal.findUniqueOrThrow({ where: { id: sellDealId } })).currentVersionId!, "sandbox")).toEqual({ ok: false, code: "ACTIVE_COMMITMENT" });
  });

  it("after the termination is recorded X's right is revoked, its actions are refused (403) and the commitment is cleared", async () => {
    const { f, caseId } = w;
    const right = await db.caseRight.findFirstOrThrow({ where: { caseId, kind: "AGENCY_MANDATE" } });
    expect(await agreeMandateTermination(f.A.user.id, f.A.org.id, right.id, "sandbox")).toEqual({ ok: true, status: "SETTLED" });
    expect(await agreeMandateTermination(f.A.user.id, f.A.org.id, right.id, "sandbox")).toEqual({ ok: true, status: "SETTLED" });

    expect(await liveRights(caseId)).toEqual([[f.A.org.id, "OWNER"]]);
    expect(await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { activeDealId: true, collectionStatus: true } })).toEqual({ activeDealId: null, collectionStatus: null });
    expect(await db.auditLog.count({ where: { action: "mandate.terminated", entityId: right.id } })).toBe(1);

    expect(await docAs(f.X.user.id, w.doc1)).toBe(403);
    expect(await payment(caseId, f.X.user.id)).toMatchObject({ ok: false });
    await expect(logAction({ caseId, agencyId, type: "call" }, "sandbox")).rejects.toThrow();
  });
  it("a fresh deal with B then agrees normally (one FeeCharge) and completes: B owns the case, B gets no X rights", async () => {
    const { f, caseId, channel } = w;
    expect(await withdrawDeal(f.A.user.id, f.A.org.id, sellDealId, "sandbox")).toMatchObject({ ok: true });
    const p = await proposeTerms(f.A.user.id, f.A.org.id, channel.B, { price: "250000" }, "sandbox");
    if (!p.ok) throw new Error(p.code);
    expect(p.dealId).not.toBe(sellDealId);
    expect(await approveDeal(f.B.user.id, f.B.org.id, p.versionId, "sandbox")).toMatchObject({ ok: true });
    const agreed = await approveDeal(f.A.user.id, f.A.org.id, p.versionId, "sandbox");
    expect(agreed).toMatchObject({ ok: true, status: "AGREED" });
    expect(await db.feeCharge.count({ where: { dealId: p.dealId } })).toBe(1);
    expect(await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { activeDealId: true } })).toEqual({ activeDealId: p.dealId });

    expect(await runHandover(f.A.user.id, f.A.org.id, p.dealId, "sandbox", billing)).toMatchObject({ ok: true, status: "PENDING" });
    await confirmPurchasePrice(f.B.user.id, f.B.org.id, p.dealId, "sandbox", billing);
    await confirmPurchasePrice(f.A.user.id, f.A.org.id, p.dealId, "sandbox", billing);
    const up = await uploadCompletionEvidence(f.B.user.id, f.B.org.id, p.dealId, { type: "application/pdf", bytes: Buffer.from("%PDF-1.4 úplata zaplacena") }, "sandbox");
    if (!up.ok) throw new Error(up.code);
    expect(await verifyCompletion(f.S.user.id, p.dealId, up.id, "sandbox", billing)).toMatchObject({ ok: true, status: "DONE" });

    expect(await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { ownerOrgId: true } })).toEqual({ ownerOrgId: f.B.org.id });
    expect(await liveRights(caseId)).toEqual([[f.A.org.id, "ARCHIVE_READONLY"], [f.B.org.id, "OWNER"]].sort());
    expect(await db.caseRight.count({ where: { caseId, orgId: f.B.org.id, kind: "AGENCY_MANDATE" } })).toBe(0);
    expect(await payment(caseId, f.X.user.id)).toMatchObject({ ok: false });
    expect(await docAs(f.X.user.id, w.doc1)).toBe(403);
  });

  it("support settles a mandate with a reason instead of the parties; nobody else can, a reason is required", async () => {
    const { f } = w;
    const kase = await db.case.create({
      data: { reference: "CZ-T29-2", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "1000.00", currency: "CZK" },
    });
    await handToX(kase.id);
    const right = await db.caseRight.findFirstOrThrow({ where: { caseId: kase.id, kind: "AGENCY_MANDATE" } });

    expect(await decideMandateTermination(f.A.user.id, right.id, "spor", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await decideMandateTermination(f.S.user.id, right.id, "  ", "sandbox")).toEqual({ ok: false, code: "REASON_REQUIRED" });
    expect(await liveRights(kase.id)).toEqual([[f.X.org.id, "AGENCY_MANDATE"]]);

    expect(await decideMandateTermination(f.S.user.id, right.id, "agentura nekoná, klient doložil výpověď", "sandbox")).toEqual({ ok: true, status: "SETTLED" });
    expect(await liveRights(kase.id)).toEqual([]);
    expect(await db.case.findUniqueOrThrow({ where: { id: kase.id }, select: { activeDealId: true, collectionStatus: true } })).toEqual({ activeDealId: null, collectionStatus: null });
    expect(await db.mandateTermination.findUniqueOrThrow({ where: { caseRightId: right.id }, select: { decidedById: true, reason: true } })).toEqual({
      decidedById: f.S.user.id,
      reason: "agentura nekoná, klient doložil výpověď",
    });
    expect(await db.auditLog.findFirst({ where: { action: "mandate.terminated", entityId: right.id }, select: { actorId: true, reason: true } })).toEqual({
      actorId: f.S.user.id,
      reason: "agentura nekoná, klient doložil výpověď",
    });
  });
});
