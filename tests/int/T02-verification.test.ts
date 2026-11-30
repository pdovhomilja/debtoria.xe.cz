import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { expressInterest, placeBindingOffer, publishOffer } from "@/lib/services/offers";
import { approveDeal, proposeTerms } from "@/lib/services/deals";
import { placeOrder } from "@/lib/services/orders";
import { completeVerification, identityStatus, startVerification } from "@/lib/services/identity";
import { representationStatus, submitRepresentation, verifyRepresentation } from "@/lib/services/representation";
import { fakeBankId } from "@/lib/providers/fakes/identity";
import { createFixtures, type Fixtures } from "./fixtures";
import { dealOnCase } from "./deal-setup";

// orders.ts reaches the storage client through documents.ts (B13); neither is used here.
vi.mock("@/lib/env", () => ({ env: { APP_ENV: "sandbox" } }));
vi.mock("@/lib/providers/storage", () => ({ storage: {} }));

let f: Fixtures;
let caseOfA: string;
let dealVersionOfA: string;
let sellOffer: string; // a published SELL offer of the verified seller A, for the buyers' binding offers

beforeAll(async () => {
  f = await createFixtures(db);
  await db.config.create({ data: { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } } });
  caseOfA = (
    await db.case.create({
      data: {
        reference: "CZ-T02-A1",
        ownerOrgId: f.A_unverified.org.id,
        debtorId: f.D.id,
        jurisdiction: "CZ",
        language: "CS",
        amount: "1000.00",
        currency: "CZK",
      },
      select: { id: true },
    })
  ).id;
  dealVersionOfA = await dealOnCase(db, caseOfA, f.A_unverified, f.B);
  const caseOfSeller = await db.case.create({
    data: { reference: "CZ-T02-S1", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "50000.00", currency: "CZK" },
    select: { id: true },
  });
  const published = await publishOffer(f.A.user.id, caseOfSeller.id, "SELL", "sandbox");
  if (!published.ok) throw new Error(published.code);
  sellOffer = published.offerId;
});

const identityFlags = () => db.identityVerification.count({ where: { status: "VERIFIED" } });
const refusals = (userId: string) =>
  db.auditLog.findMany({ where: { actorId: userId, reason: "IDENTITY_REQUIRED" }, select: { action: true, environment: true } });

describe("T02 unverified seller and buyer are blocked", () => {
  it("refuses unverified A publishOffer(SELL) and unverified B placeBindingOffer with IDENTITY_REQUIRED, audited, no flag", async () => {
    const before = await identityFlags();
    expect(await publishOffer(f.A_unverified.user.id, caseOfA, "SELL", "sandbox")).toEqual({ ok: false, code: "IDENTITY_REQUIRED" });
    expect(await placeBindingOffer(f.B_unverified.user.id, f.B_unverified.org.id, sellOffer, { price: "30000" }, "sandbox")).toEqual({
      ok: false,
      code: "IDENTITY_REQUIRED",
    });
    expect(await refusals(f.A_unverified.user.id)).toEqual([{ action: "offer.publishSell.refused", environment: "sandbox" }]);
    expect(await refusals(f.B_unverified.user.id)).toEqual([{ action: "offer.placeBinding.refused", environment: "sandbox" }]);
    expect(await identityFlags()).toBe(before);
  });

  it("refuses a suspended person the same way, and an unverified owner approveDeal and placeOrder", async () => {
    expect(await placeBindingOffer(f.B_suspended.user.id, f.B_suspended.org.id, sellOffer, { price: "30000" }, "sandbox")).toEqual({ ok: false, code: "IDENTITY_REQUIRED" });
    expect(await approveDeal(f.A_unverified.user.id, f.A_unverified.org.id, dealVersionOfA, "sandbox")).toEqual({ ok: false, code: "IDENTITY_REQUIRED" });
    expect(await placeOrder(f.A_unverified.user.id, f.A_unverified.org.id, "sandbox")).toEqual({ ok: false, code: "IDENTITY_REQUIRED" });
    expect(await refusals(f.A_unverified.user.id)).toEqual(
      expect.arrayContaining([
        { action: "deal.approve.refused", environment: "sandbox" },
        { action: "order.place.refused", environment: "sandbox" },
      ]),
    );
  });

  it("refuses unverified B a price through the channel too (proposeTerms on a SELL deal), and leaves no deal", async () => {
    const ch = await expressInterest(f.B_unverified.user.id, f.B_unverified.org.id, sellOffer, "sandbox");
    if (!ch.ok) throw new Error(ch.code);
    expect(await proposeTerms(f.B_unverified.user.id, f.B_unverified.org.id, ch.channelId, { price: "30000" }, "sandbox")).toEqual({ ok: false, code: "IDENTITY_REQUIRED" });
    expect(await db.deal.count({ where: { offerId: sellOffer, counterpartyOrgId: f.B_unverified.org.id } })).toBe(0);
  });

  it("lets a verified B place a binding offer: a deal with a priced DealVersion, audited with who and for whom, 0 FeeCharge", async () => {
    const placed = await placeBindingOffer(f.B.user.id, f.B.org.id, sellOffer, { price: "30000" }, "sandbox");
    if (!placed.ok) throw new Error(placed.code);
    const v = await db.dealVersion.findUniqueOrThrow({ where: { id: placed.versionId }, select: { n: true, dealId: true, terms: true } });
    expect(v).toMatchObject({ n: 1, dealId: placed.dealId });
    expect((v.terms as { price: unknown }).price).toEqual({ amount: "30000.00", currency: "CZK" });
    expect(await db.deal.findUniqueOrThrow({ where: { id: placed.dealId }, select: { offerId: true, counterpartyOrgId: true } })).toEqual({ offerId: sellOffer, counterpartyOrgId: f.B.org.id });
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "deal.version", dealVersionId: placed.versionId }, select: { actorId: true, actingForOrgId: true, identityVerificationId: true, representationId: true } });
    expect(audit).toMatchObject({ actorId: f.B.user.id, actingForOrgId: f.B.org.id, identityVerificationId: expect.any(String), representationId: expect.any(String) });
    expect(await db.feeCharge.count({ where: { dealId: placed.dealId } })).toBe(0);
    // Its own offer, a worker, an invalid price and an unknown offer are refused.
    expect(await placeBindingOffer(f.A.user.id, f.A.org.id, sellOffer, { price: "1" }, "sandbox")).toEqual({ ok: false, code: "OWN_OFFER" });
    expect(await placeBindingOffer(f.A_w.user.id, f.A.org.id, sellOffer, { price: "1" }, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await placeBindingOffer(f.C.user.id, f.C.org.id, sellOffer, { price: "abc" }, "sandbox")).toEqual({ ok: false, code: "INVALID_TERMS" });
    expect(await placeBindingOffer(f.C.user.id, f.C.org.id, "no-such-offer", { price: "1" }, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
  });

  it("does not gate publishOffer(COLLECT) on identity (its entry rule is D4)", async () => {
    expect(await publishOffer(f.A_unverified.user.id, caseOfA, "COLLECT", "sandbox")).toEqual({ ok: true, offerId: expect.any(String) });
  });

  it("lets A past the identity gate once the sandbox Bank iD login is VERIFIED, onto the representation gate", async () => {
    const user = f.A_unverified.user.id;
    const started = await startVerification(user, "sandbox", "cs");
    if (!started.ok) throw new Error(started.code);
    const q = new URL(started.url, "http://localhost").searchParams;
    const callback = fakeBankId.authorize({ state: q.get("state")!, nonce: q.get("nonce")!, scenario: "approve", subject: "person-a" });
    expect(await completeVerification(user, callback, "sandbox")).toEqual({ ok: true, status: "VERIFIED" });
    expect(await publishOffer(user, caseOfA, "SELL", "sandbox")).toEqual({ ok: false, code: "REPRESENTATION_REQUIRED" });
  });
});

describe("T02 representation: a verified person binds a firm only after support verifies the authority", () => {
  const evidence = { objectKey: "representations/test/evidence-1", sha256: "a".repeat(64), mimeType: "application/pdf" };

  it("refuses publish-SELL while the representation is PENDING, allows it once support verifies, and audits who and for whom", async () => {
    const user = f.A_unverified.user.id; // verified by the previous test, no representation yet
    const org = f.A_unverified.org.id;
    const identity = await identityStatus(user);
    expect(identity.status).toBe("VERIFIED");

    const submitted = await submitRepresentation(user, org, evidence, "sandbox");
    if (!submitted.ok) throw new Error(submitted.code);
    expect(await representationStatus(user, org)).toMatchObject({ status: "PENDING" });
    expect(await publishOffer(user, caseOfA, "SELL", "sandbox")).toEqual({ ok: false, code: "REPRESENTATION_REQUIRED" });
    expect(
      await db.auditLog.findMany({
        where: { actorId: user, reason: "REPRESENTATION_REQUIRED" },
        select: { action: true, identityVerificationId: true, actingForOrgId: true },
      }),
    ).toEqual([
      { action: "offer.publishSell.refused", identityVerificationId: identity.id, actingForOrgId: org },
      { action: "offer.publishSell.refused", identityVerificationId: identity.id, actingForOrgId: org },
    ]);

    expect(await verifyRepresentation(f.S.user.id, submitted.id, "VERIFIED", "Výpis z OR: jednatel", "sandbox")).toEqual({ ok: true });
    const published = await publishOffer(user, caseOfA, "SELL", "sandbox");
    if (!published.ok) throw new Error(published.code);
    expect(
      await db.auditLog.findMany({
        where: { actorId: user, action: "offer.publishSell" },
        select: { entityId: true, identityVerificationId: true, representationId: true, actingForOrgId: true },
      }),
    ).toEqual([{ entityId: published.offerId, identityVerificationId: identity.id, representationId: submitted.id, actingForOrgId: org }]);
    expect(
      await db.auditLog.findFirst({
        where: { action: "representation.verified", entityId: submitted.id },
        select: { actorId: true, representationId: true, actingForOrgId: true, reason: true },
      }),
    ).toEqual({ actorId: f.S.user.id, representationId: submitted.id, actingForOrgId: org, reason: "Výpis z OR: jednatel" });
  });

  it("accepts a support decision only from support, with a reason, on a PENDING representation", async () => {
    const user = f.B_unverified.user.id;
    const submitted = await submitRepresentation(user, f.B_unverified.org.id, evidence, "sandbox");
    if (!submitted.ok) throw new Error(submitted.code);
    expect(await verifyRepresentation(f.A.user.id, submitted.id, "VERIFIED", "self-service", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await verifyRepresentation(f.S.user.id, submitted.id, "VERIFIED", "  ", "sandbox")).toEqual({ ok: false, code: "REASON_REQUIRED" });
    expect(await verifyRepresentation(f.S.user.id, submitted.id, "REJECTED", "Plná moc bez podpisu", "sandbox")).toEqual({ ok: true });
    expect(await verifyRepresentation(f.S.user.id, submitted.id, "VERIFIED", "second try", "sandbox")).toEqual({ ok: false, code: "NOT_PENDING" });
    expect(await representationStatus(user, f.B_unverified.org.id)).toMatchObject({ status: "REJECTED", reason: "Plná moc bez podpisu" });
  });

  it("lets only an owner of the firm submit evidence", async () => {
    expect(await submitRepresentation(f.A_w.user.id, f.A.org.id, evidence, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await submitRepresentation(f.Z.user.id, f.A.org.id, evidence, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
  });
});
