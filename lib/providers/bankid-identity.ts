import { createPublicKey, randomBytes } from "node:crypto";
import type { AppEnvironment } from "@prisma/client";
import { verifyIdToken } from "@/lib/providers/oidc";
import type { IdentityAnswer, IdentityCallback, IdentityProvider } from "@/lib/providers/types";

// Outside calls (token endpoint, JWKS) give up after this; the login stays IN_PROGRESS (OUTAGE).
const TIMEOUT_MS = 10_000;

export type BankIdConfig = {
  issuer: string;
  jwksUrl: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
  redirectUri: string;
  environment: AppEnvironment;
  fetch?: typeof fetch;
};

// Bank iD over OpenID Connect (E01): authorization code flow at `<issuer>/auth`, code exchange at
// `<issuer>/token` (client_secret_post), ID token checked against the issuer's JWKS. Issuer, JWKS,
// client and scopes come from env. Every answer carries the environment the adapter was set up for.
export class BankIdIdentityProvider implements IdentityProvider {
  readonly name = "bankid";
  readonly environment: AppEnvironment;
  private readonly o: BankIdConfig;
  private readonly base: string;
  private readonly fetch: typeof fetch;

  constructor(o: BankIdConfig) {
    this.o = o;
    this.environment = o.environment;
    this.base = o.issuer.replace(/\/+$/, "");
    this.fetch = o.fetch ?? fetch;
  }

  start() {
    const state = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");
    const q = new URLSearchParams({
      client_id: this.o.clientId,
      redirect_uri: this.o.redirectUri,
      response_type: "code",
      scope: this.o.scopes,
      state,
      nonce,
    });
    return { url: `${this.base}/auth?${q}`, state, nonce };
  }

  async complete(callback: IdentityCallback): Promise<IdentityAnswer> {
    const environment = this.environment;
    if (callback.error) return { kind: "REJECTED", reason: callback.error, environment };
    if (!callback.code) return { kind: "INVALID", reason: "MALFORMED", environment };

    let idToken: unknown;
    let keys: (JsonWebKey & { kid?: string })[];
    try {
      const res = await this.fetch(`${this.base}/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: callback.code,
          redirect_uri: this.o.redirectUri,
          client_id: this.o.clientId,
          client_secret: this.o.clientSecret,
        }).toString(),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) return { kind: "OUTAGE", reason: `token endpoint HTTP ${res.status}`, environment };
      idToken = ((await res.json()) as { id_token?: unknown }).id_token;
      const jwks = await this.fetch(this.o.jwksUrl, { signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!jwks.ok) return { kind: "OUTAGE", reason: `JWKS HTTP ${jwks.status}`, environment };
      keys = ((await jwks.json()) as { keys?: typeof keys }).keys ?? [];
    } catch (e) {
      return { kind: "OUTAGE", reason: e instanceof Error ? e.message : "unreachable", environment };
    }
    if (typeof idToken !== "string") return { kind: "INVALID", reason: "MALFORMED", environment };

    let kid: unknown;
    try {
      kid = JSON.parse(Buffer.from(idToken.split(".")[0], "base64url").toString("utf8")).kid;
    } catch {
      return { kind: "INVALID", reason: "MALFORMED", environment };
    }
    const jwk = keys.find((k) => k.kty === "RSA" && k.kid === kid);
    if (!jwk) return { kind: "INVALID", reason: "BAD_SIGNATURE", environment };

    const check = verifyIdToken(idToken, {
      publicKey: createPublicKey({ key: jwk, format: "jwk" }),
      // `iss` must equal the configured issuer exactly (Bank iD's ends with a slash).
      issuer: this.o.issuer,
      audience: this.o.clientId,
      now: Math.floor(Date.now() / 1000),
    });
    if (!check.ok) return { kind: "INVALID", reason: check.reason, environment };
    return { kind: "TOKEN", subject: check.claims.sub, nonce: check.claims.nonce, environment };
  }
}
