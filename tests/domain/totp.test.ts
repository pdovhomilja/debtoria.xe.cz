import { describe, expect, it } from "vitest";
import { base32Decode, base32Encode, totp, verifyTotp } from "@/lib/auth/totp";

// RFC 6238 Appendix B, SHA-1, secret = ASCII "12345678901234567890", 8 digits.
const SECRET = Buffer.from("12345678901234567890", "ascii");
const VECTORS: [number, string][] = [
  [59, "94287082"],
  [1111111109, "07081804"],
  [1111111111, "14050471"],
  [1234567890, "89005924"],
  [2000000000, "69279037"],
  [20000000000, "65353130"],
];

describe("TOTP (RFC 6238)", () => {
  it.each(VECTORS)("t=%i → %s", (t, code) => {
    expect(totp(SECRET, t, 8)).toBe(code);
  });

  it("6 digits are the last six of the RFC value", () => {
    expect(totp(SECRET, 59)).toBe("287082");
  });

  it("base32 (RFC 4648) round-trips and matches the known encoding", () => {
    expect(base32Encode(SECRET)).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(base32Decode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ").equals(SECRET)).toBe(true);
    expect(base32Decode("gezd gnbv gy3t qojq gezd gnbv gy3t qojq").equals(SECRET)).toBe(true);
  });

  it("accepts the previous, current and next 30 s step and nothing further; returns the step", () => {
    const b32 = base32Encode(SECRET);
    const now = 1111111111; // step 37037037
    expect(verifyTotp(b32, totp(SECRET, now), now)).toBe(37037037);
    expect(verifyTotp(b32, totp(SECRET, now - 30), now)).toBe(37037036);
    expect(verifyTotp(b32, totp(SECRET, now + 30), now)).toBe(37037038);
    expect(verifyTotp(b32, totp(SECRET, now - 60), now)).toBeNull();
    expect(verifyTotp(b32, totp(SECRET, now + 60), now)).toBeNull();
    expect(verifyTotp(b32, "12345", now)).toBeNull();
    expect(verifyTotp(b32, "abcdef", now)).toBeNull();
  });
});
