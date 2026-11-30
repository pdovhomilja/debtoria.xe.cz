import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { closeOffer, publishOffer } from "@/lib/services/offers";
import { createFixtures, type Fixtures } from "./fixtures";

// A11 review #3: concurrent publish hit the one-open-offer index (P2002) and concurrent close
// hit P2025; both surfaced as a 500.
let f: Fixtures;
let caseId: string;

beforeAll(async () => {
  f = await createFixtures(db);
  await db.config.create({ data: { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } } });
  const kase = await db.case.create({
    data: { reference: "CZ-RACE-F1", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "400000.00", currency: "CZK" },
    select: { id: true },
  });
  caseId = kase.id;
});

describe("offer publish and close under concurrent clicks", () => {
  it("turns 20 concurrent publishes into one offer, one id for every caller and one audit row", async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => publishOffer(f.A.user.id, caseId, "SELL", "sandbox")));
    const ids = new Set(results.map((r) => (r.ok ? r.offerId : r.code)));
    expect(ids.size).toBe(1);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(await db.offer.count({ where: { caseId, type: "SELL" } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: "offer.publishSell" } })).toBe(1);
  }, 60_000);

  it("turns 20 concurrent closes into one closed offer and one audit row, every caller ok", async () => {
    const offer = await db.offer.findFirstOrThrow({ where: { caseId, type: "SELL" }, select: { id: true } });
    const results = await Promise.all(Array.from({ length: 20 }, () => closeOffer(f.A.user.id, offer.id, "sandbox")));
    expect(results).toEqual(Array.from({ length: 20 }, () => ({ ok: true })));
    expect((await db.offer.findUniqueOrThrow({ where: { id: offer.id } })).status).toBe("CLOSED");
    expect(await db.auditLog.count({ where: { action: "offer.close", entityId: offer.id } })).toBe(1);
  }, 60_000);
});
