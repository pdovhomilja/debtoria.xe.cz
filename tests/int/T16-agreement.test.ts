import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dealWorld, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));

const { proposeTerms, approveDeal, confirmDeal } = await import("@/lib/services/deals");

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

});
