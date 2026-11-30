import { generateKeyPairSync, sign } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { completeVerification, identityStatus, startVerification } from "@/lib/services/identity";
import { fakeBankId, SANDBOX_CLIENT_ID, SANDBOX_ISSUER, type SandboxScenario } from "@/lib/providers/fakes/identity";
import { BankIdIdentityProvider } from "@/lib/providers/bankid-identity";
import { GET as callbackRoute } from "@/app/api/identity/callback/route";
import { POST as startRoute } from "@/app/api/identity/start/route";
import { identityProvider } from "@/lib/providers";
import { createFixtures, type Fixtures } from "./fixtures";

// The callback route reads the session cookie through next/headers; the session row itself is real.
let sessionCookie: string | undefined;
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));
const appEnv = vi.hoisted(() => ({
  APP_ENV: "sandbox" as "sandbox" | "production",
  APP_URL: "https://app.test",
  // lib/providers builds the storage client at import.
  MINIO_ENDPOINT: "localhost",
  MINIO_PORT: 9,
  MINIO_USE_SSL: false,
  MINIO_ACCESS_KEY: "x",
  MINIO_SECRET_KEY: "x",
  MINIO_BUCKET: "x",
  PROVIDER_IDENTITY: "sandbox" as "sandbox" | "bankid",
  BANKID_ISSUER: "https://oidc.bankid.test",
  BANKID_JWKS_URL: "https://oidc.bankid.test/.well-known/jwks",
  BANKID_CLIENT_ID: "debtoria-prod",
  BANKID_CLIENT_SECRET: "secret-test",
  BANKID_SCOPES: "openid profile.name",
}));
vi.mock("@/lib/env", () => ({ env: appEnv }));

async function signIn(userId: string) {
  const s = await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 60_000), mfaVerifiedAt: new Date() } });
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

// ---------- E01: the Bank iD adapter against a local issuer (JWKS fixture + token endpoint) ----------
// Not the real Bank iD (needs a contract and keys); Pavel checks one real login in production.
const BANKID = {
  issuer: "https://oidc.bankid.test",
  jwksUrl: "https://oidc.bankid.test/.well-known/jwks",
  clientId: "debtoria-prod",
  clientSecret: "secret-test",
  scopes: "openid profile.name",
  redirectUri: "https://app.test/api/identity/callback",
};
const issuerKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwks = { keys: [{ ...issuerKeys.publicKey.export({ format: "jwk" }), kid: "k1", use: "sig", alg: "RS256" }] };
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
function mintToken(claims: object, key = issuerKeys.privateKey, kid = "k1") {
  const head = `${b64({ alg: "RS256", typ: "JWT", kid })}.${b64(claims)}`;
  return `${head}.${sign("sha256", Buffer.from(head), key).toString("base64url")}`;
}

// What the local token endpoint answers for the next code exchange, and what it was asked.
let nextToken: (nonce: string) => string;
const tokenRequests: URLSearchParams[] = [];
const issuerFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  if (url === BANKID.jwksUrl) return Response.json(jwks);
  if (url === `${BANKID.issuer}/token`) {
    const body = new URLSearchParams(String(init?.body));
    tokenRequests.push(body);
    return Response.json({ access_token: "at", token_type: "Bearer", id_token: nextToken(body.get("code")!) });
  }
  return new Response("not found", { status: 404 });
};
const bankId = (environment: "sandbox" | "production" = "production") =>
  new BankIdIdentityProvider({ ...BANKID, environment, fetch: issuerFetch });

// Starts a production login with the adapter; the code the issuer sends back carries the nonce
// so the local token endpoint can put it in the ID token.
async function bankIdLogin(userId: string, provider = bankId()) {
  const started = await startVerification(userId, "production", "cs", provider);
  if (!started.ok) throw new Error(started.code);
  const url = new URL(started.url);
  return { state: url.searchParams.get("state")!, nonce: url.searchParams.get("nonce")!, url };
}
const now = () => Math.floor(Date.now() / 1000);
const claimsFor = (nonce: string, over: object = {}) => ({
  iss: BANKID.issuer,
  aud: BANKID.clientId,
  sub: "bankid-subject-1",
  nonce,
  iat: now(),
  exp: now() + 300,
  ...over,
});

describe("T04 production: Bank iD adapter (E01)", () => {
  it("a valid token → VERIFIED, stamped production; the login goes to Bank iD with the env scopes", async () => {
    const user = f.Z.user.id;
    await db.identityVerification.deleteMany({ where: { userId: user } });
    const { state, nonce, url } = await bankIdLogin(user);
    expect(`${url.origin}${url.pathname}`).toBe(`${BANKID.issuer}/auth`);
    expect(url.searchParams.get("scope")).toBe(BANKID.scopes);
    expect(url.searchParams.get("client_id")).toBe(BANKID.clientId);
    expect(url.searchParams.get("redirect_uri")).toBe(BANKID.redirectUri);
    expect(url.searchParams.get("response_type")).toBe("code");

    nextToken = () => mintToken(claimsFor(nonce));
    expect(await completeVerification(user, { state, code: "code-1" }, "production", bankId())).toEqual({ ok: true, status: "VERIFIED" });
    expect(tokenRequests.at(-1)?.get("code")).toBe("code-1");
    expect(await identityStatus(user)).toMatchObject({ status: "VERIFIED", environment: "production" });
    const row = await db.identityVerification.findFirstOrThrow({ where: { userId: user, status: "VERIFIED" } });
    expect(row).toMatchObject({ provider: "bankid", environment: "production", subjectRef: "bankid-subject-1" });
  });

  const refusedCases: [string, (nonce: string) => string, string][] = [
    ["a wrong iss", (n) => mintToken(claimsFor(n, { iss: "https://evil.example" })), "BAD_ISSUER"],
    ["a wrong aud", (n) => mintToken(claimsFor(n, { aud: "someone-else" })), "BAD_AUDIENCE"],
    ["a token from the Bank iD sandbox issuer", (n) => mintToken(claimsFor(n, { iss: "https://oidc.sandbox.bankid.cz/" })), "BAD_ISSUER"],
    ["a token from Debtoria's sandbox issuer (its own key)", (n) => mintToken(claimsFor(n, { iss: SANDBOX_ISSUER, aud: SANDBOX_CLIENT_ID }), otherKeys.privateKey, "sandbox"), "BAD_SIGNATURE"],
    ["an expired token", (n) => mintToken(claimsFor(n, { iat: now() - 3600, exp: now() - 60 })), "EXPIRED"],
    ["a token signed by a key not in the JWKS", (n) => mintToken(claimsFor(n), otherKeys.privateKey), "BAD_SIGNATURE"],
  ];
  it.each(refusedCases)("refuses %s in production: no flag, an audit row with the reason", async (_, token, reason) => {
    const user = f.Y.user.id;
    await db.identityVerification.deleteMany({ where: { userId: user } });
    const { state, nonce } = await bankIdLogin(user);
    nextToken = () => token(nonce);
    expect(await completeVerification(user, { state, code: "c" }, "production", bankId())).toEqual({ ok: false, code: reason });
    expect(await flags(user)).toBe(0);
    expect((await identityStatus(user)).status).toBe("IN_PROGRESS");
    expect((await refusals(user)).at(-1)).toMatchObject({ reason, environment: "production" });
  });

  it("refuses a replayed nonce (a valid token from an earlier login) and a replayed callback", async () => {
    const user = f.X.user.id;
    await db.identityVerification.deleteMany({ where: { userId: user } });
    const first = await bankIdLogin(user);
    const firstToken = mintToken(claimsFor(first.nonce));
    nextToken = () => firstToken;
    expect(await completeVerification(user, { state: first.state, code: "c1" }, "production", bankId())).toEqual({ ok: true, status: "VERIFIED" });
    expect(await completeVerification(user, { state: first.state, code: "c1" }, "production", bankId())).toEqual({ ok: false, code: "ALREADY_USED" });

    // A VERIFIED person cannot start another login (§6); reset to replay the old token into a new login.
    await db.identityVerification.deleteMany({ where: { userId: user } });
    const second = await bankIdLogin(user);
    expect(await completeVerification(user, { state: second.state, code: "c2" }, "production", bankId())).toEqual({ ok: false, code: "NONCE_MISMATCH" });
    expect(await flags(user)).toBe(0);
  });

  it("refuses an answer from an adapter set up for the sandbox when the app runs in production", async () => {
    const user = f.L.user.id;
    await db.identityVerification.deleteMany({ where: { userId: user } });
    const sandboxBankId = bankId("sandbox");
    expect(await startVerification(user, "production", "cs", sandboxBankId)).toEqual({ ok: false, code: "PROVIDER_UNAVAILABLE" });
    const { state, nonce } = await bankIdLogin(user);
    nextToken = () => mintToken(claimsFor(nonce));
    expect(await completeVerification(user, { state, code: "c" }, "production", sandboxBankId)).toEqual({ ok: false, code: "ENVIRONMENT_MISMATCH" });
    expect(await flags(user)).toBe(0);
  });

  it("PROVIDER_IDENTITY picks the provider: sandbox issuer by default, nothing in production, Bank iD when set", async () => {
    try {
      expect(identityProvider()).toBe(fakeBankId);
      appEnv.APP_ENV = "production";
      expect(identityProvider()).toBeNull();
      appEnv.PROVIDER_IDENTITY = "bankid";
      const p = identityProvider();
      expect(p).toBeInstanceOf(BankIdIdentityProvider);
      expect(p?.environment).toBe("production");

      // The start route sends a production login to Bank iD's authorization endpoint.
      const user = f.Z.user.id;
      await db.identityVerification.deleteMany({ where: { userId: user } });
      await signIn(user);
      const res = await startRoute(new Request("https://app.test/api/identity/start", { method: "POST", body: new URLSearchParams({ locale: "cs" }) }));
      expect(res.status).toBe(303);
      const to = new URL(res.headers.get("location")!);
      expect(`${to.origin}${to.pathname}`).toBe("https://oidc.bankid.test/auth");
      expect(to.searchParams.get("redirect_uri")).toBe("https://app.test/api/identity/callback");
      expect(await db.identityVerification.count({ where: { userId: user, provider: "bankid", environment: "production" } })).toBe(1);
    } finally {
      appEnv.APP_ENV = "sandbox";
      appEnv.PROVIDER_IDENTITY = "sandbox";
    }
  });

  it("Bank iD down → OUTAGE, the login stays IN_PROGRESS", async () => {
    const user = f.C.user.id;
    await db.identityVerification.deleteMany({ where: { userId: user } });
    const { state } = await bankIdLogin(user);
    const down = new BankIdIdentityProvider({ ...BANKID, environment: "production", fetch: async () => new Response("", { status: 503 }) });
    expect(await completeVerification(user, { state, code: "c" }, "production", down)).toEqual({ ok: false, code: "OUTAGE" });
    expect((await identityStatus(user)).status).toBe("IN_PROGRESS");
  });
});
