import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { getSession } from "@/lib/auth/session";
import { placeBindingOffer, publishOffer } from "@/lib/services/offers";
import { identityStatus, suspendIdentity } from "@/lib/services/identity";
import { representationStatus, revokeRepresentation } from "@/lib/services/representation";
import { approveDeal, confirmDeal } from "@/lib/services/deals";
import { createFixtures, type Fixtures } from "./fixtures";
import { dealOnCase } from "./deal-setup";
import { seedPriceList } from "@/prisma/price-list";

let sessionCookie: string | undefined;
vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", () => ({ env: { APP_ENV: "sandbox" } }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

let f: Fixtures;
let caseOfA: string;
let sellOfferOfA: string; // published in the first test, while A still represents the firm

beforeAll(async () => {
  f = await createFixtures(db);
  await db.config.create({ data: { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } } });
  caseOfA = (
    await db.case.create({
      data: {
        reference: "CZ-T06-A1",
        ownerOrgId: f.A.org.id,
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

// The user id the app takes from A's cookie: the session outlives the authority it was opened with.
async function sessionUser(): Promise<string | null> {
  return (await getSession())?.user.id ?? null;
}

describe("T06 authority removed mid-deal", () => {
  it("refuses A's next guarded call from the same session once support revokes the representation", async () => {
    sessionCookie = (await db.session.create({ data: { userId: f.A.user.id, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
    const published = await publishOffer(await sessionUser(), caseOfA, "SELL", "sandbox");
    expect(published).toEqual({ ok: true, offerId: expect.any(String) });
    if (published.ok) sellOfferOfA = published.offerId;

    const rep = (await representationStatus(f.A.user.id, f.A.org.id))!;
    expect(await revokeRepresentation(f.A.user.id, rep.id, "self-revoke", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await revokeRepresentation(f.S.user.id, rep.id, "Jednatel odvolán, výpis z OR", "sandbox")).toEqual({ ok: true });

    expect(await sessionUser()).toBe(f.A.user.id); // the session still stands
    expect(await publishOffer(await sessionUser(), caseOfA, "SELL", "sandbox")).toEqual({ ok: false, code: "REPRESENTATION_REQUIRED" });
    expect(await placeBindingOffer(await sessionUser(), f.A.org.id, sellOfferOfA, { price: "500" }, "sandbox")).toEqual({ ok: false, code: "REPRESENTATION_REQUIRED" });
    expect(await representationStatus(f.A.user.id, f.A.org.id)).toMatchObject({ status: "REVOKED", reason: "Jednatel odvolán, výpis z OR" });
    expect(
      await db.auditLog.findFirst({ where: { action: "representation.revoked", entityId: rep.id }, select: { actorId: true, reason: true, actingForOrgId: true } }),
    ).toEqual({ actorId: f.S.user.id, reason: "Jednatel odvolán, výpis z OR", actingForOrgId: f.A.org.id });
    expect(await revokeRepresentation(f.S.user.id, rep.id, "again", "sandbox")).toEqual({ ok: false, code: "NOT_VERIFIED" });
  });

  it("refuses B's next guarded call from the same session once support suspends B's identity", async () => {
    sessionCookie = (await db.session.create({ data: { userId: f.B.user.id, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
    await seedPriceList(db);
    await db.config.upsert({
      where: { key_environment: { key: "d1", environment: "sandbox" } },
      update: {},
      create: { key: "d1", environment: "sandbox", value: { feeScheduleVersion: { COLLECT: 1, SELL: 1 } } },
    });
    expect(await placeBindingOffer(await sessionUser(), f.B.org.id, sellOfferOfA, { price: "500" }, "sandbox")).toMatchObject({ ok: true, n: 1 });

    expect(await suspendIdentity(f.B.user.id, f.B.user.id, "self", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await suspendIdentity(f.S.user.id, f.B.user.id, " ", "sandbox")).toEqual({ ok: false, code: "REASON_REQUIRED" });
    expect(await suspendIdentity(f.S.user.id, f.B.user.id, "Podezření na převzetí účtu", "sandbox")).toEqual({ ok: true });

    expect(await placeBindingOffer(await sessionUser(), f.B.org.id, sellOfferOfA, { price: "600" }, "sandbox")).toEqual({ ok: false, code: "IDENTITY_REQUIRED" });
    const identity = await identityStatus(f.B.user.id);
    expect(identity.status).toBe("SUSPENDED");
    expect(
      await db.auditLog.findFirst({ where: { action: "identity.suspended" }, select: { actorId: true, identityVerificationId: true, reason: true } }),
    ).toEqual({ actorId: f.S.user.id, identityVerificationId: identity.id, reason: "Podezření na převzetí účtu" });
    expect(await suspendIdentity(f.S.user.id, f.B.user.id, "again", "sandbox")).toEqual({ ok: false, code: "NOT_VERIFIED" });
  });
});

describe("T06 authority removed between the two approvals", () => {
  // Case of C, Z the counterparty (both untouched by the tests above): Z proposes, C approves first.
  async function dealAwaitingZ(reference: string) {
    const kase = await db.case.create({
      data: { reference, ownerOrgId: f.C.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "1000.00", currency: "CZK" },
      select: { id: true },
    });
    const v1 = await dealOnCase(db, kase.id, f.C, f.Z);
    expect(await approveDeal(f.C.user.id, f.C.org.id, v1, "sandbox")).toMatchObject({ ok: true, status: "AWAITING_COUNTERPARTY" });
    return { caseId: kase.id, v1 };
  }

  const nothingAgreed = async (caseId: string) => {
    expect(await db.feeCharge.count()).toBe(0);
    expect(await db.deal.count({ where: { status: "AGREED" } })).toBe(0);
    expect((await db.case.findUniqueOrThrow({ where: { id: caseId } })).activeDealId).toBeNull();
  };

  it("refuses Z's final confirmation from the old session once Z's representation is revoked: no deal, no fee, audited with the reason", async () => {
    const { caseId, v1 } = await dealAwaitingZ("CZ-T06-C1");
    sessionCookie = (await db.session.create({ data: { userId: f.Z.user.id, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
    const rep = (await representationStatus(f.Z.user.id, f.Z.org.id))!;
    expect(await revokeRepresentation(f.S.user.id, rep.id, "Plná moc odvolána", "sandbox")).toEqual({ ok: true });

    expect(await confirmDeal(await sessionUser(), f.Z.org.id, v1, "z-1", "sandbox")).toEqual({ ok: false, code: "REPRESENTATION_REQUIRED" });
    await nothingAgreed(caseId);
    expect(await db.approval.count({ where: { dealVersionId: v1 } })).toBe(1);
    expect(await db.auditLog.findFirst({ where: { action: "deal.approve.refused", actorId: f.Z.user.id }, select: { reason: true, actingForOrgId: true } })).toEqual({
      reason: "REPRESENTATION_REQUIRED",
      actingForOrgId: f.Z.org.id,
    });
  });

  it("re-checks inside the transaction: a suspension that lands while the confirmation waits for the case lock refuses it", async () => {
    // Z again, now with a fresh representation, so only the suspension below can refuse.
    await db.representation.updateMany({ where: { userId: f.Z.user.id, status: "REVOKED" }, data: { status: "VERIFIED" } });
    const { caseId, v1 } = await dealAwaitingZ("CZ-T06-C2");
    let pending: ReturnType<typeof confirmDeal> | undefined;
    await db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${caseId} FOR UPDATE`;
        pending = confirmDeal(f.Z.user.id, f.Z.org.id, v1, "z-2", "sandbox");
        // Wait until the confirmation passed its first check and queues behind our lock.
        while (!(await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_locks WHERE NOT granted`)[0].n) await new Promise((r) => setTimeout(r, 10));
        expect(await suspendIdentity(f.S.user.id, f.Z.user.id, "Podezření na převzetí účtu", "sandbox")).toEqual({ ok: true });
      },
      { timeout: 30_000 },
    );
    expect(await pending).toEqual({ ok: false, code: "IDENTITY_REQUIRED" });
    await nothingAgreed(caseId);
    expect(await db.auditLog.count({ where: { action: "deal.approve.refused", actorId: f.Z.user.id, reason: "IDENTITY_REQUIRED" } })).toBe(1);
  });
});
