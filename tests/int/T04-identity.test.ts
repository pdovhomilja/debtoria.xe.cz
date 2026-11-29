import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { completeVerification, identityStatus, startVerification } from "@/lib/services/identity";
import { fakeBankId, type SandboxScenario } from "@/lib/providers/fakes/identity";
import { GET as callbackRoute } from "@/app/api/identity/callback/route";
import { createFixtures, type Fixtures } from "./fixtures";

// The callback route reads the session cookie through next/headers; the session row itself is real.
let sessionCookie: string | undefined;
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));
const appEnv = vi.hoisted(() => ({ APP_ENV: "sandbox" as "sandbox" | "production", APP_URL: "https://app.test" }));
vi.mock("@/lib/env", () => ({ env: appEnv }));

async function signIn(userId: string) {
  const s = await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 60_000) } });
  sessionCookie = s.id;
}
const callbackRequest = (c: { state: string; code?: string; error?: string }) =>
  new Request(`https://app.test/api/identity/callback?${new URLSearchParams(c)}`);

let f: Fixtures;
beforeAll(async () => {
  f = await createFixtures(db);
});

// Starts a login for the user and returns what the sandbox issuer would send back for the scenario.
async function login(userId: string, scenario: SandboxScenario) {
  const started = await startVerification(userId, "sandbox", "cs");
  if (!started.ok) throw new Error(started.code);
  const url = new URL(started.url, "http://localhost");
  const state = url.searchParams.get("state")!;
  const nonce = url.searchParams.get("nonce")!;
  return fakeBankId.authorize({ state, nonce, scenario, subject: `person-${userId}` });
}

const flags = (userId: string) =>
  db.identityVerification.count({ where: { userId, status: { in: ["VERIFIED", "REJECTED"] } } });
const refusals = (userId: string) =>
  db.auditLog.findMany({ where: { actorId: userId, action: "identity.refused" }, orderBy: { createdAt: "asc" } });

describe("T04 verification failures, sandbox ≠ production", () => {
  it("approve → VERIFIED, with an audit row", async () => {
    const user = f.A_unverified.user.id;
    expect((await identityStatus(user)).status).toBe("NOT_VERIFIED");
    expect(await completeVerification(user, await login(user, "approve"), "sandbox")).toEqual({ ok: true, status: "VERIFIED" });
    expect((await identityStatus(user)).status).toBe("VERIFIED");
    expect(await db.auditLog.count({ where: { actorId: user, action: "identity.verified", environment: "sandbox" } })).toBe(1);
  });

  it("reject → REJECTED", async () => {
    const user = f.B_unverified.user.id;
    expect(await completeVerification(user, await login(user, "reject"), "sandbox")).toEqual({ ok: true, status: "REJECTED" });
    expect((await identityStatus(user)).status).toBe("REJECTED");
  });

  it("outage → stays IN_PROGRESS, and a retry can still verify", async () => {
    const user = f.C.user.id;
    await db.identityVerification.deleteMany({ where: { userId: user } });
    const res = await completeVerification(user, await login(user, "outage"), "sandbox");
    expect(res).toEqual({ ok: false, code: "OUTAGE" });
    expect((await identityStatus(user)).status).toBe("IN_PROGRESS");
    expect(await completeVerification(user, await login(user, "approve"), "sandbox")).toEqual({ ok: true, status: "VERIFIED" });
  });

  it("refuses B's state on A's session: A not verified, B's login untouched", async () => {
    const a = f.A_suspended.user.id;
    const b = f.B_suspended.user.id;
    const bCallback = await login(b, "approve");
    expect(await completeVerification(a, bCallback, "sandbox")).toEqual({ ok: false, code: "STATE_USER_MISMATCH" });
    expect((await identityStatus(a)).status).toBe("SUSPENDED");
    expect((await identityStatus(b)).status).toBe("SUSPENDED");
    expect((await refusals(a)).map((r) => r.reason)).toEqual(["STATE_USER_MISMATCH"]);
  });

  it("refuses a replayed callback; refuses the sandbox issuer's replayed (old) answer", async () => {
    const user = f.X.user.id;
    await db.identityVerification.deleteMany({ where: { userId: user } });
    const callback = await login(user, "approve");
    expect(await completeVerification(user, callback, "sandbox")).toEqual({ ok: true, status: "VERIFIED" });
    expect(await completeVerification(user, callback, "sandbox")).toEqual({ ok: false, code: "ALREADY_USED" });

    // A VERIFIED person cannot start another login (§6); reset to test the issuer's old answer.
    await db.identityVerification.deleteMany({ where: { userId: user } });
    const old = await login(user, "replay");
    expect(await completeVerification(user, old, "sandbox")).toEqual({ ok: false, code: "EXPIRED" });
    expect((await refusals(user)).map((r) => r.reason)).toEqual(["ALREADY_USED", "EXPIRED"]);
  });

  it("refuses an answer issued for another login (foreign_user) and a forged code", async () => {
    const user = f.Y.user.id;
    await db.identityVerification.deleteMany({ where: { userId: user } });
    expect(await completeVerification(user, await login(user, "foreign_user"), "sandbox")).toEqual({
      ok: false,
      code: "NONCE_MISMATCH",
    });
    const forged = { ...(await login(user, "approve")), code: "eyJmb3JnZWQiOnRydWV9" };
    expect(await completeVerification(user, forged, "sandbox")).toEqual({ ok: false, code: "MALFORMED" });
    expect(await flags(user)).toBe(0);
    expect((await identityStatus(user)).status).toBe("IN_PROGRESS");
  });

  it("refuses a sandbox-issued answer presented with APP_ENV=production", async () => {
    const user = f.X0.user.id;
    await db.identityVerification.deleteMany({ where: { userId: user } });
    const callback = await login(user, "approve");
    expect(await completeVerification(user, callback, "production")).toEqual({ ok: false, code: "ENVIRONMENT_MISMATCH" });
    expect(await flags(user)).toBe(0);
    const [row] = await refusals(user);
    expect(row).toMatchObject({ reason: "ENVIRONMENT_MISMATCH", environment: "production" });
  });

  it("production has no identity provider yet: starting there is refused, nothing is written", async () => {
    const user = f.Z.user.id;
    const before = await db.identityVerification.count({ where: { userId: user } });
    expect(await startVerification(user, "production", "cs")).toEqual({ ok: false, code: "PROVIDER_UNAVAILABLE" });
    expect(await db.identityVerification.count({ where: { userId: user } })).toBe(before);
  });

  it("a VERIFIED person cannot start a new login, so a later reject cannot downgrade them (§6)", async () => {
    const user = f.S.user.id;
    const before = await db.identityVerification.count({ where: { userId: user } });
    expect(await startVerification(user, "sandbox", "cs")).toEqual({ ok: false, code: "ALREADY_VERIFIED" });
    expect(await db.identityVerification.count({ where: { userId: user } })).toBe(before);
    expect((await identityStatus(user)).status).toBe("VERIFIED");
  });

  it("refuses an unknown state", async () => {
    const user = f.L.user.id;
    expect(await completeVerification(user, { state: "nope", code: "x" }, "sandbox")).toEqual({ ok: false, code: "UNKNOWN_STATE" });
    expect((await refusals(user)).map((r) => r.reason)).toEqual(["UNKNOWN_STATE"]);
  });

  it("route: B's state on A's session → redirect with the refusal, A not verified", async () => {
    const a = f.A.user.id;
    const b = f.B.user.id;
    await db.identityVerification.deleteMany({ where: { userId: { in: [a, b] } } });
    const bCallback = await login(b, "approve");
    await signIn(a);
    const res = await callbackRoute(callbackRequest(bCallback));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("https://app.test/cs/panel/overeni?result=STATE_USER_MISMATCH");
    expect((await identityStatus(a)).status).toBe("NOT_VERIFIED");
  });

  it("route: A's own approve answer → VERIFIED; with APP_ENV=production the same kind of answer is refused", async () => {
    const a = f.A.user.id;
    await signIn(a);
    const res = await callbackRoute(callbackRequest(await login(a, "approve")));
    expect(res.headers.get("location")).toBe("https://app.test/cs/panel/overeni?result=VERIFIED");
    expect((await identityStatus(a)).status).toBe("VERIFIED");

    const b = f.B.user.id;
    await signIn(b);
    const sandboxAnswer = await login(b, "approve");
    appEnv.APP_ENV = "production";
    try {
      const refused = await callbackRoute(callbackRequest(sandboxAnswer));
      expect(refused.headers.get("location")).toBe("https://app.test/cs/panel/overeni?result=ENVIRONMENT_MISMATCH");
    } finally {
      appEnv.APP_ENV = "sandbox";
    }
    expect((await identityStatus(b)).status).toBe("IN_PROGRESS");
  });

  it("route: no session → 401, nothing settled", async () => {
    sessionCookie = undefined;
    const res = await callbackRoute(callbackRequest({ state: "x", code: "y" }));
    expect(res.status).toBe(401);
  });
});
