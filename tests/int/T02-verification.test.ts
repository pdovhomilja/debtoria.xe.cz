import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { placeBindingOffer, publishOffer } from "@/lib/services/offers";
import { approveDeal } from "@/lib/services/deals";
import { placeOrder } from "@/lib/services/orders";
import { completeVerification, startVerification } from "@/lib/services/identity";
import { fakeBankId } from "@/lib/providers/fakes/identity";
import { createFixtures, type Fixtures } from "./fixtures";

let f: Fixtures;
let caseOfA: string;

beforeAll(async () => {
  f = await createFixtures(db);
  caseOfA = (
    await db.case.create({
      data: {
        reference: "CZ-T02-A1",
        creditorOrgId: f.A_unverified.org.id,
        debtorId: f.D.id,
        jurisdiction: "CZ",
        language: "CS",
        amount: "1000.00",
        currency: "CZK",
      },
      select: { id: true },
    })
  ).id;
});

const identityFlags = () => db.identityVerification.count({ where: { status: "VERIFIED" } });
const refusals = (userId: string) =>
  db.auditLog.findMany({ where: { actorId: userId, reason: "IDENTITY_REQUIRED" }, select: { action: true, environment: true } });

describe("T02 unverified seller and buyer are blocked", () => {
  it("refuses unverified A publishOffer(SELL) and unverified B placeBindingOffer with IDENTITY_REQUIRED, audited, no flag", async () => {
    const before = await identityFlags();
    expect(await publishOffer(f.A_unverified.user.id, caseOfA, "SELL", "sandbox")).toEqual({ ok: false, code: "IDENTITY_REQUIRED" });
    expect(await placeBindingOffer(f.B_unverified.user.id, f.B_unverified.org.id, "sandbox")).toEqual({
      ok: false,
      code: "IDENTITY_REQUIRED",
    });
    expect(await refusals(f.A_unverified.user.id)).toEqual([{ action: "offer.publishSell.refused", environment: "sandbox" }]);
    expect(await refusals(f.B_unverified.user.id)).toEqual([{ action: "offer.placeBinding.refused", environment: "sandbox" }]);
    expect(await identityFlags()).toBe(before);
  });

  it("refuses a suspended person the same way, and an unverified owner approveDeal and placeOrder", async () => {
    expect(await placeBindingOffer(f.B_suspended.user.id, f.B_suspended.org.id, "sandbox")).toEqual({ ok: false, code: "IDENTITY_REQUIRED" });
    expect(await approveDeal(f.A_unverified.user.id, caseOfA, "sandbox")).toEqual({ ok: false, code: "IDENTITY_REQUIRED" });
    expect(await placeOrder(f.A_unverified.user.id, f.A_unverified.org.id, "sandbox")).toEqual({ ok: false, code: "IDENTITY_REQUIRED" });
    expect(await refusals(f.A_unverified.user.id)).toEqual(
      expect.arrayContaining([
        { action: "deal.approve.refused", environment: "sandbox" },
        { action: "order.place.refused", environment: "sandbox" },
      ]),
    );
  });

  it("does not gate publishOffer(COLLECT) on identity (its entry rule is D4)", async () => {
    expect(await publishOffer(f.A_unverified.user.id, caseOfA, "COLLECT", "sandbox")).toEqual({ ok: false, code: "NOT_IMPLEMENTED" });
  });

  it("lets A past the identity gate once the sandbox Bank iD login is VERIFIED (stubs: NOT_IMPLEMENTED)", async () => {
    const user = f.A_unverified.user.id;
    const started = await startVerification(user, "sandbox", "cs");
    if (!started.ok) throw new Error(started.code);
    const q = new URL(started.url, "http://localhost").searchParams;
    const callback = fakeBankId.authorize({ state: q.get("state")!, nonce: q.get("nonce")!, scenario: "approve", subject: "person-a" });
    expect(await completeVerification(user, callback, "sandbox")).toEqual({ ok: true, status: "VERIFIED" });
    expect(await publishOffer(user, caseOfA, "SELL", "sandbox")).toEqual({ ok: false, code: "NOT_IMPLEMENTED" });
  });
});
