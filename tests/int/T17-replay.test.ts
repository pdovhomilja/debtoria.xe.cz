import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dealOnCase, dealWorld, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));

const { proposeTerms, approveDeal, confirmDeal } = await import("@/lib/services/deals");

let w: DealWorld;
let dealId: string;
let v1: string;
let agreed: unknown; // the original result of B's final confirmation

beforeAll(async () => {
  w = await dealWorld(db);
  const { f, channel } = w;
  const p = await proposeTerms(f.A.user.id, f.A.org.id, channel.B, { price: "250000" }, "sandbox");
  if (!p.ok) throw new Error(p.code);
  dealId = p.dealId;
  v1 = p.versionId;
});

describe("T17 double click, replays", () => {
  it("refuses a confirmation that would not complete the deal: nothing approved", async () => {
    expect(await confirmDeal(w.f.B.user.id, w.f.B.org.id, v1, "early", "sandbox")).toEqual({ ok: false, code: "NOT_FINAL" });
    expect(await db.approval.count()).toBe(0);
  });

  it("agrees once when B's final confirmation arrives twice at the same moment; both calls return the same deal", async () => {
    const { f } = w;
    expect(await approveDeal(f.A.user.id, f.A.org.id, v1, "sandbox")).toMatchObject({ ok: true });
    const [r1, r2] = await Promise.all([
      confirmDeal(f.B.user.id, f.B.org.id, v1, "dbl-1", "sandbox"),
      approveDeal(f.B.user.id, f.B.org.id, v1, "sandbox", "dbl-2"), // the screen's button: the final step goes to confirmDeal
    ]);
    expect(r1).toMatchObject({ ok: true, dealId, status: "AGREED", agreedVersionId: v1 });
    expect(r2).toEqual(r1);
    agreed = r1;
    expect(await db.deal.count({ where: { status: "AGREED" } })).toBe(1);
    expect(await db.feeCharge.count()).toBe(1);
    expect(await db.approval.count({ where: { dealVersionId: v1 } })).toBe(2);
    expect(await db.auditLog.count({ where: { action: "deal.agree" } })).toBe(1);
  });

  it("returns the stored result to a replay after a lost response (simulated timeout), with no new row", async () => {
    const { f } = w;
    const key = (await db.approval.findFirstOrThrow({ where: { dealVersionId: v1, side: "COUNTERPARTY" } })).idempotencyKey!;
    // The client timed out and never saw the original result; it sends the same request again.
    const replay = await confirmDeal(f.B.user.id, f.B.org.id, v1, key, "sandbox");
    expect(replay).toEqual(agreed);
    expect(replay).toMatchObject({ ok: true, dealId, agreedVersionId: v1, feeChargeIds: [(await db.feeCharge.findFirstOrThrow()).id] });
    expect(await db.feeCharge.count()).toBe(1);
    expect(await db.approval.count()).toBe(2);
  });

  it("refuses a key that was used for another version", async () => {
    const { f } = w;
    // F1's offer closed at AGREED (U06): the other version is a deal on a second case.
    const kase = await db.case.create({
      data: { reference: "CZ-T17-2", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "1000.00", currency: "CZK" },
      select: { id: true },
    });
    const other = await dealOnCase(db, kase.id, f.A, f.C);
    const key = (await db.approval.findFirstOrThrow({ where: { dealVersionId: v1, side: "COUNTERPARTY" } })).idempotencyKey!;
    expect(await confirmDeal(f.C.user.id, f.C.org.id, other, key, "sandbox")).toEqual({ ok: false, code: "IDEMPOTENCY_KEY_REUSED" });
  });
});
