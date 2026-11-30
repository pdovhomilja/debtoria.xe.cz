import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dealWorld, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));

const { proposeTerms, approveDeal, confirmDeal } = await import("@/lib/services/deals");

let w: DealWorld;
const deal: Record<"B" | "C", { id: string; v1: string }> = {} as never;

beforeAll(async () => {
  w = await dealWorld(db);
  const { f, channel } = w;
  // Two incompatible sales of the same case F1: A approves both versions, B and C each hold the final click.
  for (const who of ["B", "C"] as const) {
    const p = await proposeTerms(f.A.user.id, f.A.org.id, channel[who], { price: who === "B" ? "250000" : "260000" }, "sandbox");
    if (!p.ok) throw new Error(p.code);
    deal[who] = { id: p.dealId, v1: p.versionId };
    expect(await approveDeal(f.A.user.id, f.A.org.id, p.versionId, "sandbox")).toMatchObject({ ok: true, status: "AWAITING_COUNTERPARTY" });
  }
});

describe("T18 two buyers finish at once", () => {
  it("agrees exactly one deal; the other gets CASE_COMMITTED with no approval, fee or right", async () => {
    const { f } = w;
    const [rb, rc] = await Promise.all([
      confirmDeal(f.B.user.id, f.B.org.id, deal.B.v1, "b-1", "sandbox"),
      confirmDeal(f.C.user.id, f.C.org.id, deal.C.v1, "c-1", "sandbox"),
    ]);
    const results = [rb, rc];
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, code: "CASE_COMMITTED" }]);

    const winner = rb.ok ? "B" : "C";
    const loser = rb.ok ? "C" : "B";
    expect(await db.deal.findMany({ where: { status: "AGREED" }, select: { id: true } })).toEqual([{ id: deal[winner].id }]);
    expect((await db.case.findUniqueOrThrow({ where: { id: w.caseId } })).activeDealId).toBe(deal[winner].id);
    expect(await db.feeCharge.count({ where: { dealId: deal[loser].id } })).toBe(0);
    expect(await db.feeCharge.count()).toBe(1);
    expect(await db.approval.count({ where: { dealVersionId: deal[loser].v1 } })).toBe(1); // only A's
    expect((await db.deal.findUniqueOrThrow({ where: { id: deal[loser].id } })).status).toBe("AWAITING_COUNTERPARTY");
    expect(await db.caseRight.count({ where: { caseId: w.caseId } })).toBe(0);

    // The loser trying again changes nothing.
    expect(await confirmDeal(f[loser].user.id, f[loser].org.id, deal[loser].v1, `${loser}-2`, "sandbox")).toEqual({ ok: false, code: "CASE_COMMITTED" });
    expect(await db.feeCharge.count()).toBe(1);
  });
});
