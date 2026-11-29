import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyIdToken } from "@/lib/providers/oidc";

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });

const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
function mint(claims: object, key = privateKey) {
  const head = `${b64({ alg: "RS256", typ: "JWT" })}.${b64(claims)}`;
  return `${head}.${sign("sha256", Buffer.from(head), key).toString("base64url")}`;
}

const NOW = 1_800_000_000;
const expected = { publicKey, issuer: "https://issuer.test", audience: "debtoria", now: NOW };
const good = { iss: "https://issuer.test", aud: "debtoria", sub: "person-1", nonce: "n-1", exp: NOW + 60, iat: NOW };

describe("verifyIdToken", () => {
  it("accepts a token signed by the issuer's key with the expected iss and aud", () => {
    expect(verifyIdToken(mint(good), expected)).toEqual({ ok: true, claims: good });
  });

  it.each([
    ["a token signed by another key", mint(good, other.privateKey), "BAD_SIGNATURE"],
    ["a token with a changed payload", mint(good).replace(/\.[^.]+\./, `.${b64({ ...good, sub: "person-2" })}.`), "BAD_SIGNATURE"],
    ["another issuer", mint({ ...good, iss: "https://other.test" }), "BAD_ISSUER"],
    ["another audience", mint({ ...good, aud: "someone-else" }), "BAD_AUDIENCE"],
    ["an expired token", mint({ ...good, exp: NOW - 1 }), "EXPIRED"],
    ["garbage", "not-a-jwt", "MALFORMED"],
    ["alg none", `${b64({ alg: "none" })}.${b64(good)}.`, "MALFORMED"],
  ])("refuses %s", (_name, token, reason) => {
    expect(verifyIdToken(token, expected)).toEqual({ ok: false, reason });
  });
});
