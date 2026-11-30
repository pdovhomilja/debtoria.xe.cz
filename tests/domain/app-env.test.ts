import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const required = {
  DATABASE_URL: "postgresql://x",
  SESSION_SECRET: "x",
  MINIO_ENDPOINT: "x",
  MINIO_PORT: "9000",
  MINIO_ACCESS_KEY: "x",
  MINIO_SECRET_KEY: "x",
  MINIO_BUCKET: "x",
  APP_URL: "http://x",
};

async function loadEnv(appEnv: string | undefined) {
  vi.stubEnv("APP_ENV", appEnv);
  return (await import("@/lib/env")).env;
}

describe("APP_ENV", () => {
  beforeEach(() => {
    vi.resetModules();
    for (const [k, v] of Object.entries(required)) vi.stubEnv(k, v);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("defaults to sandbox", async () => {
    expect((await loadEnv(undefined)).APP_ENV).toBe("sandbox");
  });

  it("accepts production", async () => {
    expect((await loadEnv("production")).APP_ENV).toBe("production");
  });

  it("rejects anything else", async () => {
    await expect(loadEnv("staging")).rejects.toThrow();
  });
});

describe("PROVIDER_BILLING (B03)", () => {
  beforeEach(() => {
    vi.resetModules();
    for (const [k, v] of Object.entries(required)) vi.stubEnv(k, v);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("defaults to the fake", async () => {
    expect((await loadEnv(undefined)).PROVIDER_BILLING).toBe("fake");
  });

  it("stripe without both Stripe keys refuses to start", async () => {
    vi.stubEnv("PROVIDER_BILLING", "stripe");
    vi.stubEnv("STRIPE_SECRET_KEY", "sk_test_x");
    await expect(loadEnv(undefined)).rejects.toThrow(/STRIPE_WEBHOOK_SECRET/);
    vi.resetModules();
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_x");
    expect((await loadEnv(undefined)).PROVIDER_BILLING).toBe("stripe");
  });
});

describe("PROVIDER_RENDERER (B07)", () => {
  beforeEach(() => {
    vi.resetModules();
    for (const [k, v] of Object.entries(required)) vi.stubEnv(k, v);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("defaults to the HTML renderer", async () => {
    expect((await loadEnv(undefined)).PROVIDER_RENDERER).toBe("html");
  });

  it("gotenberg without GOTENBERG_URL refuses to start", async () => {
    vi.stubEnv("PROVIDER_RENDERER", "gotenberg");
    await expect(loadEnv(undefined)).rejects.toThrow(/GOTENBERG_URL/);
    vi.resetModules();
    vi.stubEnv("GOTENBERG_URL", "http://gotenberg:3000");
    expect((await loadEnv(undefined)).PROVIDER_RENDERER).toBe("gotenberg");
  });
});

describe("PROVIDER_IDENTITY (E01)", () => {
  beforeEach(() => {
    vi.resetModules();
    for (const [k, v] of Object.entries(required)) vi.stubEnv(k, v);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("defaults to the sandbox issuer", async () => {
    expect((await loadEnv(undefined)).PROVIDER_IDENTITY).toBe("sandbox");
  });

  it("bankid without its issuer, JWKS, client and scopes refuses to start", async () => {
    vi.stubEnv("PROVIDER_IDENTITY", "bankid");
    vi.stubEnv("BANKID_ISSUER", "https://oidc.bankid.cz/");
    vi.stubEnv("BANKID_JWKS_URL", "https://oidc.bankid.cz/.well-known/jwks");
    vi.stubEnv("BANKID_CLIENT_ID", "client");
    vi.stubEnv("BANKID_CLIENT_SECRET", "secret");
    await expect(loadEnv("production")).rejects.toThrow(/BANKID_SCOPES/);
    vi.resetModules();
    vi.stubEnv("BANKID_SCOPES", "openid profile.name");
    expect((await loadEnv("production")).PROVIDER_IDENTITY).toBe("bankid");
  });
});
