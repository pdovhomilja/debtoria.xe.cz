import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { getSession } from "@/lib/auth/session";
import { placeBindingOffer, publishOffer } from "@/lib/services/offers";
import { identityStatus, suspendIdentity } from "@/lib/services/identity";
import { representationStatus, revokeRepresentation } from "@/lib/services/representation";
import { createFixtures, type Fixtures } from "./fixtures";

let sessionCookie: string | undefined;
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

let f: Fixtures;
let caseOfA: string;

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
    sessionCookie = (await db.session.create({ data: { userId: f.A.user.id, expiresAt: new Date(Date.now() + 3_600_000) } })).id;
    expect(await publishOffer(await sessionUser(), caseOfA, "SELL", "sandbox")).toEqual({ ok: true, offerId: expect.any(String) });

    const rep = (await representationStatus(f.A.user.id, f.A.org.id))!;
    expect(await revokeRepresentation(f.A.user.id, rep.id, "self-revoke", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await revokeRepresentation(f.S.user.id, rep.id, "Jednatel odvolán, výpis z OR", "sandbox")).toEqual({ ok: true });

    expect(await sessionUser()).toBe(f.A.user.id); // the session still stands
    expect(await publishOffer(await sessionUser(), caseOfA, "SELL", "sandbox")).toEqual({ ok: false, code: "REPRESENTATION_REQUIRED" });
    expect(await placeBindingOffer(await sessionUser(), f.A.org.id, "sandbox")).toEqual({ ok: false, code: "REPRESENTATION_REQUIRED" });
    expect(await representationStatus(f.A.user.id, f.A.org.id)).toMatchObject({ status: "REVOKED", reason: "Jednatel odvolán, výpis z OR" });
    expect(
      await db.auditLog.findFirst({ where: { action: "representation.revoked", entityId: rep.id }, select: { actorId: true, reason: true, actingForOrgId: true } }),
    ).toEqual({ actorId: f.S.user.id, reason: "Jednatel odvolán, výpis z OR", actingForOrgId: f.A.org.id });
    expect(await revokeRepresentation(f.S.user.id, rep.id, "again", "sandbox")).toEqual({ ok: false, code: "NOT_VERIFIED" });
  });

  it("refuses B's next guarded call from the same session once support suspends B's identity", async () => {
    sessionCookie = (await db.session.create({ data: { userId: f.B.user.id, expiresAt: new Date(Date.now() + 3_600_000) } })).id;
    expect(await placeBindingOffer(await sessionUser(), f.B.org.id, "sandbox")).toEqual({ ok: false, code: "NOT_IMPLEMENTED" });

    expect(await suspendIdentity(f.B.user.id, f.B.user.id, "self", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await suspendIdentity(f.S.user.id, f.B.user.id, " ", "sandbox")).toEqual({ ok: false, code: "REASON_REQUIRED" });
    expect(await suspendIdentity(f.S.user.id, f.B.user.id, "Podezření na převzetí účtu", "sandbox")).toEqual({ ok: true });

    expect(await placeBindingOffer(await sessionUser(), f.B.org.id, "sandbox")).toEqual({ ok: false, code: "IDENTITY_REQUIRED" });
    const identity = await identityStatus(f.B.user.id);
    expect(identity.status).toBe("SUSPENDED");
    expect(
      await db.auditLog.findFirst({ where: { action: "identity.suspended" }, select: { actorId: true, identityVerificationId: true, reason: true } }),
    ).toEqual({ actorId: f.S.user.id, identityVerificationId: identity.id, reason: "Podezření na převzetí účtu" });
    expect(await suspendIdentity(f.S.user.id, f.B.user.id, "again", "sandbox")).toEqual({ ok: false, code: "NOT_VERIFIED" });
  });
});
