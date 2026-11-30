import { generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";
import { verifyIdToken } from "@/lib/providers/oidc";
import type { IdentityCallback, IdentityProvider, KycProvider } from "@/lib/providers/types";

export const fakeIdentityProvider: KycProvider = {
  async verifyCompany(i) {
    if (i.legalName.includes("REJECT")) {
      return { status: "REJECTED", data: {} };
    }
    return {
      status: "VERIFIED",
      data: {
        registry: i.countryCode === "CZ" ? "ARES" : "ORSR",
        registryId: i.registryId,
        legalName: i.legalName,
        checkedAt: new Date().toISOString(),
      },
    };
  },

  async verifyPerson(i) {
    if (i.name.includes("REJECT")) {
      return { status: "REJECTED", data: {} };
    }
    return {
      status: "VERIFIED",
      data: { method: "document+liveness(sandbox)", checkedAt: new Date().toISOString() },
    };
  },
};

// ---------- Sandbox Bank iD: a fake OIDC issuer ----------
// Its login page is /[locale]/panel/overeni/sandbox (sandbox only). The key pair is made per
// process, so no secret lives in the repo and a sandbox token can never verify anywhere else.

export const SANDBOX_ISSUER = "https://sandbox-bankid.debtoria.invalid";
export const SANDBOX_CLIENT_ID = "debtoria-sandbox";

export const SANDBOX_SCENARIOS = ["approve", "reject", "outage", "foreign_user", "replay"] as const;
export type SandboxScenario = (typeof SANDBOX_SCENARIOS)[number];

const g = globalThis as typeof globalThis & { __sandboxBankIdKeys?: { publicKey: KeyObject; privateKey: KeyObject } };
const keys = (g.__sandboxBankIdKeys ??= generateKeyPairSync("rsa", { modulusLength: 2048 }));

const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
function mint(claims: object) {
  const head = `${b64({ alg: "RS256", typ: "JWT" })}.${b64(claims)}`;
  return `${head}.${sign("sha256", Buffer.from(head), keys.privateKey).toString("base64url")}`;
}
const random = () => randomBytes(32).toString("base64url");

type Code = { scenario: SandboxScenario; idToken: string };

export const fakeBankId: IdentityProvider & {
  authorize(i: { state: string; nonce: string; scenario: SandboxScenario; subject: string }): IdentityCallback;
} = {
  name: "sandbox-bankid",
  environment: "sandbox",

  start({ uiLocale }) {
    const state = random();
    const nonce = random();
    const q = new URLSearchParams({ state, nonce });
    return { url: `/${uiLocale}/panel/overeni/sandbox?${q}`, state, nonce };
  },

  // What the issuer sends back to the callback for each scenario.
  authorize({ state, nonce, scenario, subject }) {
    if (scenario === "reject") return { state, error: "access_denied" };
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: SANDBOX_ISSUER,
      aud: SANDBOX_CLIENT_ID,
      sub: subject,
      // foreign_user: an answer issued for someone else's login; replay: an old answer seen before.
      nonce: scenario === "foreign_user" ? random() : nonce,
      iat: scenario === "replay" ? now - 3600 : now,
      exp: scenario === "replay" ? now - 3000 : now + 300,
    };
    const code: Code = { scenario, idToken: mint(claims) };
    return { state, code: b64(code) };
  },

  async complete(callback) {
    if (callback.error) return { kind: "REJECTED", reason: callback.error, environment: "sandbox" };
    let code: Code;
    try {
      code = JSON.parse(Buffer.from(callback.code ?? "", "base64url").toString("utf8"));
    } catch {
      return { kind: "INVALID", reason: "MALFORMED", environment: "sandbox" };
    }
    if (code?.scenario === "outage") return { kind: "OUTAGE", reason: "token endpoint unavailable (sandbox)", environment: "sandbox" };
    if (typeof code?.idToken !== "string") return { kind: "INVALID", reason: "MALFORMED", environment: "sandbox" };
    const check = verifyIdToken(code.idToken, {
      publicKey: keys.publicKey,
      issuer: SANDBOX_ISSUER,
      audience: SANDBOX_CLIENT_ID,
      now: Math.floor(Date.now() / 1000),
    });
    if (!check.ok) return { kind: "INVALID", reason: check.reason, environment: "sandbox" };
    return { kind: "TOKEN", subject: check.claims.sub, nonce: check.claims.nonce, environment: "sandbox" };
  },
};
