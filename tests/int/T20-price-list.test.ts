import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { grantU1 } from "./channel-setup";
import { dealWorld, setD1, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));

const { proposeTerms, approveDeal, confirmDeal } = await import("@/lib/services/deals");
const { sendFree } = await import("@/lib/services/channels");

let w: DealWorld;

beforeAll(async () => {
  w = await dealWorld(db);
});

// The owner proposes and approves; returns the version the counterparty would confirm.
async function approvedByA(who: "B" | "C", environment: "sandbox" | "production") {
  const { f, channel } = w;
  const p = await proposeTerms(f.A.user.id, f.A.org.id, channel[who], { price: "250000" }, environment);
  if (!p.ok) throw new Error(p.code);
  expect(await approveDeal(f.A.user.id, f.A.org.id, p.versionId, environment)).toMatchObject({ ok: true, status: "AWAITING_COUNTERPARTY" });
  return p.versionId;
}

const nothingCommitted = async () => {
  expect(await db.feeCharge.count()).toBe(0);
  expect(await db.deal.count({ where: { status: "AGREED" } })).toBe(0);
  expect((await db.case.findUniqueOrThrow({ where: { id: w.caseId } })).activeDealId).toBeNull();
};

describe("T20 missing or changed price list", () => {
  it("refuses B's final confirmation with FEE_SCHEDULE_CHANGED when D1 points to another schedule after A's approval; a free message still delivers", async () => {
    const { f, channel } = w;
    const v1 = await approvedByA("B", "sandbox");
    await setD1(db, 2);
    expect(await confirmDeal(f.B.user.id, f.B.org.id, v1, "b-1", "sandbox")).toEqual({ ok: false, code: "FEE_SCHEDULE_CHANGED" });
    // The screen's button goes through approveDeal: the same refusal, and no new version reopens the deal.
    const versions = await db.dealVersion.count();
    expect(await approveDeal(f.B.user.id, f.B.org.id, v1, "sandbox", "b-1b")).toEqual({ ok: false, code: "FEE_SCHEDULE_CHANGED" });
    expect(await db.dealVersion.count()).toBe(versions);
    expect(await db.deal.findFirstOrThrow({ where: { counterpartyOrgId: f.B.org.id } })).toMatchObject({ currentVersionId: v1, status: "AWAITING_COUNTERPARTY" });
    await nothingCommitted();
    expect(await db.approval.count({ where: { dealVersionId: v1 } })).toBe(1);

    await grantU1(db, w, f.B.org.id);
    expect(await sendFree(f.B.user.id, f.B.org.id, channel.B, { body: "Ceník se změnil?" }, "sandbox")).toEqual({ ok: true, messageId: expect.any(String) });
    await setD1(db, 1);
  });

  it("refuses with FEE_SCHEDULE_CHANGED when D1 or the schedule row is removed", async () => {
    const { f } = w;
    const v = (await db.deal.findFirstOrThrow({ where: { counterpartyOrgId: f.B.org.id } })).currentVersionId!;
    const d1 = await db.config.delete({ where: { key_environment: { key: "d1", environment: "sandbox" } } });
    expect(await confirmDeal(f.B.user.id, f.B.org.id, v, "b-2", "sandbox")).toEqual({ ok: false, code: "FEE_SCHEDULE_CHANGED" });
    await db.config.create({ data: { key: d1.key, environment: d1.environment, status: d1.status, value: d1.value! } });

    const schedule = await db.feeSchedule.delete({ where: { dealType_version_environment: { dealType: "SELL", version: 1, environment: "sandbox" } } });
    expect(await confirmDeal(f.B.user.id, f.B.org.id, v, "b-3", "sandbox")).toEqual({ ok: false, code: "FEE_SCHEDULE_CHANGED" });
    await db.feeSchedule.create({ data: { ...schedule, payers: schedule.payers! } });
    await nothingCommitted();
  });

  it("refuses CONFIG_NOT_APPROVED in production while the fee schedule is TEST, also with D1 approved", async () => {
    const { f } = w;
    await db.config.create({ data: { key: "d1", environment: "production", status: "APPROVED", value: { feeScheduleVersion: { COLLECT: 1, SELL: 1 } } } });
    const v = await approvedByA("C", "production");
    expect(await confirmDeal(f.C.user.id, f.C.org.id, v, "c-1", "production")).toEqual({ ok: false, code: "CONFIG_NOT_APPROVED" });
    expect(await approveDeal(f.C.user.id, f.C.org.id, v, "production", "c-1b")).toEqual({ ok: false, code: "CONFIG_NOT_APPROVED" });
    // D1 itself not approved: the same refusal.
    await db.config.update({ where: { key_environment: { key: "d1", environment: "production" } }, data: { status: "TEST" } });
    expect(await confirmDeal(f.C.user.id, f.C.org.id, v, "c-2", "production")).toEqual({ ok: false, code: "CONFIG_NOT_APPROVED" });
    await nothingCommitted();
  });

  it("charges 600 Kč to the owner and 400 Kč to the counterparty under the two-payer schedule, nothing else", async () => {
    const { f } = w;
    await setD1(db, 2);
    const deal = await db.deal.findFirstOrThrow({ where: { counterpartyOrgId: f.B.org.id } });
    // A's approval writes the version with the new schedule (A15 versioning); B completes it.
    const old = deal.currentVersionId!;
    expect(await approveDeal(f.A.user.id, f.A.org.id, old, "sandbox")).toEqual({ ok: false, code: "STALE_VERSION" });
    const v2 = (await db.deal.findUniqueOrThrow({ where: { id: deal.id } })).currentVersionId!;
    expect(await approveDeal(f.A.user.id, f.A.org.id, v2, "sandbox")).toMatchObject({ ok: true });
    expect(await confirmDeal(f.B.user.id, f.B.org.id, v2, "b-4", "sandbox")).toMatchObject({ ok: true, status: "AGREED" });

    const fees = await db.feeCharge.findMany({ select: { payerOrgId: true, amount: true }, orderBy: { amount: "desc" } });
    expect(fees.map((c) => ({ payerOrgId: c.payerOrgId, amount: c.amount.toFixed(2) }))).toEqual([
      { payerOrgId: f.A.org.id, amount: "600.00" },
      { payerOrgId: f.B.org.id, amount: "400.00" },
    ]);
  });
});
