import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { expressInterest, publishOffer } from "@/lib/services/offers";
import { listMessages, moderateMessage, sendFree, sendStructured } from "@/lib/services/channels";
import { seedPriceList } from "@/prisma/price-list";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
import { createFixtures, type Fixtures } from "./fixtures";

let f: Fixtures;
let offerId: string;

const chargeable = async () => ({
  feeCharges: await db.feeCharge.count(),
  orders: await db.order.count(),
  packageUsages: await db.packageUsage.count(),
});

beforeAll(async () => {
  f = await createFixtures(db);
  await db.config.create({ data: { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } } });
  const kase = await db.case.create({
    data: { reference: "CZ-T12-F1", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "400000.00", currency: "CZK" },
    select: { id: true },
  });
  const offer = await publishOffer(f.A.user.id, kase.id, "SELL", "sandbox");
  if (!offer.ok) throw new Error(offer.code);
  offerId = offer.offerId;
});

describe("T12 notifications and interest always free", () => {
  it("turns 100 'Mám zájem' clicks from B (50 at once, then 50 in a row) into 1 channel, 0 FeeCharge, 0 Order, 0 PackageUsage", async () => {
    const ids = new Set<string>();
    const burst = await Promise.all(Array.from({ length: 50 }, () => expressInterest(f.B.user.id, f.B.org.id, offerId, "sandbox")));
    for (const r of burst) {
      if (!r.ok) throw new Error(r.code);
      ids.add(r.channelId);
    }
    for (let i = 0; i < 50; i++) {
      const r = await expressInterest(f.B.user.id, f.B.org.id, offerId, "sandbox");
      if (!r.ok) throw new Error(r.code);
      ids.add(r.channelId);
    }

    expect(ids.size).toBe(1);
    expect(await db.channel.count({ where: { offerId } })).toBe(1);
    expect(await chargeable()).toEqual({ feeCharges: 0, orders: 0, packageUsages: 0 });
    expect(await db.auditLog.count({ where: { action: "offer.interest", actingForOrgId: f.B.org.id } })).toBe(1);
  }, 60_000);

  it("gives C its own channel, refuses the owner, worker A_w and a visitor, and still charges nothing", async () => {
    const c = await expressInterest(f.C.user.id, f.C.org.id, offerId, "sandbox");
    expect(c).toEqual({ ok: true, channelId: expect.any(String) });
    expect(await db.channel.count({ where: { offerId } })).toBe(2);

    expect(await expressInterest(f.A.user.id, f.A.org.id, offerId, "sandbox")).toEqual({ ok: false, code: "OWN_OFFER" });
    expect(await expressInterest(f.A_w.user.id, f.A.org.id, offerId, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await expressInterest(null, f.B.org.id, offerId, "sandbox")).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await expressInterest(f.Z.user.id, f.B.org.id, offerId, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" }); // Z acting as B
    expect(await chargeable()).toEqual({ feeCharges: 0, orders: 0, packageUsages: 0 });
  });

  it("delivers 102 messages and moderation decisions for a firm with no plan, an expired package and a used-up package, charging nothing", async () => {
    await seedPriceList(db);
    // A firm without a subscription is on FREE (B02).
    const pkg = async (orgId: string, userId: string, validUntil: Date, unitsTotal: number) => {
      const order = await db.order.create({
        data: { orgId, kind: "PACKAGE", ref: "SMS_100", priceSnapshot: {}, confirmedById: userId, confirmedAt: new Date(), idempotencyKey: `t12-${orgId}` },
      });
      await db.packageBalance.create({ data: { orgId, packageCode: "SMS_100", unitsTotal, validUntil, orderId: order.id } });
    };
    await pkg(f.C.org.id, f.C.user.id, new Date(Date.now() - 86_400_000), 100); // expired
    await pkg(f.X.org.id, f.X.user.id, new Date(Date.now() + 86_400_000), 0); // no credit left
    const before = await chargeable();

    for (const who of ["B", "C", "X"] as const) {
      const ch = await expressInterest(f[who].user.id, f[who].org.id, offerId, "sandbox");
      if (!ch.ok) throw new Error(ch.code);
      await db.accessGrant.create({
        data: { offerId, granteeOrgId: f[who].org.id, purpose: "posouzení", validUntil: new Date(Date.now() + 86_400_000), ownerApprovedAt: new Date(), granteeAcceptedAt: new Date(), termsVersion: "test@1" },
      });
      const expected: string[] = [];
      for (let i = 0; i < 17; i++) {
        const fromOwner = i % 2 === 0;
        const [u, o] = fromOwner ? [f.A.user.id, f.A.org.id] : [f[who].user.id, f[who].org.id];
        const s = await sendStructured(u, o, ch.channelId, { type: "PROPOSE_TERMS", values: { price: 1000 + i, currency: "CZK" } }, "sandbox");
        const free = await sendFree(u, o, ch.channelId, { body: `zpráva ${i}` }, "sandbox");
        if (!s.ok || !free.ok) throw new Error("send");
        expect(await moderateMessage(f.S.user.id, free.messageId, "APPROVED", "sandbox")).toEqual({ ok: true });
        expected.push(s.messageId, free.messageId);
      }
      for (const [u, o] of [[f.A.user.id, f.A.org.id], [f[who].user.id, f[who].org.id]]) {
        const seen = await listMessages(u, o, ch.channelId);
        expect(seen.ok && seen.messages.map((m) => m.id)).toEqual(expected);
      }
    }
    expect(await db.message.count({ where: { channel: { offerId } } })).toBe(102);
    expect(await chargeable()).toEqual(before);
    expect(before).toEqual({ feeCharges: 0, orders: 2, packageUsages: 0 });
  }, 120_000);

  it("in READ_ONLY (unpaid past the grace period): activation refused, message and notification delivered both ways, 0 FeeCharge", async () => {
    const { activateCase } = await import("@/lib/services/claims");
    await db.config.create({ data: { key: "d6", environment: "sandbox", status: "TEST", value: { graceDays: 7 } } });
    // A paid START until 8 days ago and never renewed: past the 7 grace days.
    await db.subscription.create({ data: { orgId: f.A.org.id, planCode: "START", period: "MONTH", status: "ACTIVE", currentPeriodEnd: new Date(Date.now() - 8 * 86_400_000) } });
    const draft = await db.case.create({
      data: {
        reference: "CZ-T12-RO",
        ownerOrgId: f.A.org.id,
        debtorId: f.D.id,
        jurisdiction: "CZ",
        language: "CS",
        amount: "1000.00",
        currency: "CZK",
        manageStage: "DRAFT",
        claimItems: { create: { ownerOrgId: f.A.org.id, sourceId: "T12-RO-1", principal: "1000.00", currency: "CZK", dueDate: new Date("2026-01-31"), confirmedById: f.A.user.id, confirmedAt: new Date() } },
      },
      select: { id: true },
    });
    const before = await chargeable();

    expect(await activateCase(f.A.user.id, draft.id, "sandbox")).toEqual({ ok: false, code: "READ_ONLY" });
    expect((await db.case.findUniqueOrThrow({ where: { id: draft.id } })).manageStage).toBe("DRAFT");
    expect(await db.caseSlot.count({ where: { orgId: f.A.org.id } })).toBe(0);

    const ch = await expressInterest(f.B.user.id, f.B.org.id, offerId, "sandbox");
    if (!ch.ok) throw new Error(ch.code);
    const inbox = (userId: string) => db.notification.count({ where: { userId, template: "channel.message", channel: "inapp" } });
    const [aBefore, bBefore] = [await inbox(f.A.user.id), await inbox(f.B.user.id)];
    const toA = await sendStructured(f.B.user.id, f.B.org.id, ch.channelId, { type: "PROPOSE_TERMS", values: { price: 5000, currency: "CZK" } }, "sandbox");
    const fromA = await sendStructured(f.A.user.id, f.A.org.id, ch.channelId, { type: "PROPOSE_TERMS", values: { price: 6000, currency: "CZK" } }, "sandbox");
    expect(toA.ok && fromA.ok).toBe(true);
    const seen = await listMessages(f.A.user.id, f.A.org.id, ch.channelId);
    expect(seen.ok && seen.messages.map((m) => m.id)).toEqual(expect.arrayContaining([toA.ok && toA.messageId, fromA.ok && fromA.messageId]));
    expect(await inbox(f.A.user.id)).toBe(aBefore + 1);
    expect(await inbox(f.B.user.id)).toBe(bBefore + 1);

    expect(await chargeable()).toEqual(before);
    expect(await db.feeCharge.count()).toBe(0);
  });
});
