import { verify, type KeyObject } from "node:crypto";

// OpenID Connect ID token check shared by the sandbox issuer and the real Bank iD adapter (E01):
// RS256 signature against the issuer's key, then iss, aud and exp. The nonce is checked by the
// caller against the stored hash of the login it started.

export type IdTokenClaims = { iss: string; aud: string; sub: string; nonce: string; exp: number; iat?: number };

export type IdTokenCheck =
  | { ok: true; claims: IdTokenClaims }
  | { ok: false; reason: "MALFORMED" | "BAD_SIGNATURE" | "BAD_ISSUER" | "BAD_AUDIENCE" | "EXPIRED" };

export function verifyIdToken(
  token: string,
  expected: { publicKey: KeyObject; issuer: string; audience: string; now: number },
): IdTokenCheck {
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "MALFORMED" };
  const [head, body, signature] = parts;

  let header: { alg?: unknown };
  let claims: IdTokenClaims;
  try {
    header = JSON.parse(Buffer.from(head, "base64url").toString("utf8"));
    claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "MALFORMED" };
  }
  if (header.alg !== "RS256" || !signature) return { ok: false, reason: "MALFORMED" };

  const signed = verify("sha256", Buffer.from(`${head}.${body}`), expected.publicKey, Buffer.from(signature, "base64url"));
  if (!signed) return { ok: false, reason: "BAD_SIGNATURE" };
  if (claims.iss !== expected.issuer) return { ok: false, reason: "BAD_ISSUER" };
  if (claims.aud !== expected.audience) return { ok: false, reason: "BAD_AUDIENCE" };
  if (typeof claims.exp !== "number" || claims.exp <= expected.now) return { ok: false, reason: "EXPIRED" };
  return { ok: true, claims };
}
