import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { expressInterest, publishOffer } from "@/lib/services/offers";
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
});
