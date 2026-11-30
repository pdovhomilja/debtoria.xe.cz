import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { seedPriceList } from "@/prisma/price-list";
import { createFixtures, type Fixtures } from "./fixtures";

vi.mock("server-only", () => ({}));
const env = vi.hoisted(() => ({
  APP_ENV: "sandbox" as "sandbox" | "production",
  APP_URL: "https://app.test",
  MINIO_ENDPOINT: "localhost",
  MINIO_PORT: 9,
  MINIO_USE_SSL: false,
  MINIO_ACCESS_KEY: "x",
  MINIO_SECRET_KEY: "x",
  MINIO_BUCKET: "x",
  PROVIDER_BILLING: "stripe" as "fake" | "stripe",
  STRIPE_SECRET_KEY: "sk_test_debtoria",
  STRIPE_WEBHOOK_SECRET: "whsec_test_debtoria",
}));
vi.mock("@/lib/env", () => ({ env }));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { POST } = await import("@/app/api/billing/webhook/route");
const { StripeBillingProvider } = await import("@/lib/providers/stripe-billing");
const { billingProvider } = await import("@/lib/providers");
const { fakeBillingProvider } = await import("@/lib/providers/fakes/billing");
const { billingPortal, checkout } = await import("@/lib/services/subscriptions");

const SECRET = "whsec_test_debtoria";
const fixture = readFileSync("tests/fixtures/stripe/invoice-paid-subscription.json", "utf8");

// Stripe's scheme: v1 = HMAC-SHA256(secret, `${t}.${body}`), header `t=…,v1=…`.
function signature(body: string, t = Math.floor(Date.now() / 1000), secret = SECRET): string {
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

function webhook(body: string, header = signature(body)): Promise<Response> {
  return POST(new Request("https://app.test/api/billing/webhook", { method: "POST", body, headers: { "stripe-signature": header } }));
}

let f: Fixtures;

beforeAll(async () => {
  f = await createFixtures(db);
  await seedPriceList(db);
});

describe("Stripe webhook (B03)", () => {
  it("refuses a tampered payload with 400 and changes nothing", async () => {
    const body = fixture.replace("__ORG_ID__", f.A.org.id);
    const res = await webhook(body.replace('"planCode": "START"', '"planCode": "SCALE"'), signature(body));
    expect(res.status).toBe(400);
    expect(await db.providerEvent.count()).toBe(0);
    expect(await db.subscription.count({ where: { orgId: f.A.org.id } })).toBe(0);
  });

  it("applies a signed invoice.paid once: the same event twice → one subscription write, one audit row", async () => {
    const body = fixture.replace("__ORG_ID__", f.B.org.id);
    const first = await webhook(body);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ received: true, duplicate: false });
    const sub = await db.subscription.findUniqueOrThrow({ where: { orgId: f.B.org.id } });
    expect(sub).toMatchObject({ planCode: "START", period: "MONTH", status: "ACTIVE", providerRef: "sub_1QTestSubscript01" });
    expect(sub.currentPeriodEnd).toEqual(new Date(1798797600 * 1000));

    await db.subscription.update({ where: { orgId: f.B.org.id }, data: { status: "CANCELED" } }); // a second apply would undo this
    const again = await webhook(body);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ received: true, duplicate: true });
    expect((await db.subscription.findUniqueOrThrow({ where: { orgId: f.B.org.id } })).status).toBe("CANCELED");
    expect(await db.providerEvent.count({ where: { provider: "stripe", eventId: "evt_1QTestSubPaid0001" } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: "subscription.paid", entityId: f.B.org.id } })).toBe(1);
  });

  it("rejects a test-mode (sandbox) event in production, and a live event in sandbox, before any write", async () => {
    const body = fixture.replace("__ORG_ID__", f.C.org.id).replaceAll("evt_1QTestSubPaid0001", "evt_env_1");
    env.APP_ENV = "production";
    try {
      const res = await webhook(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "ENVIRONMENT_MISMATCH" });
    } finally {
      env.APP_ENV = "sandbox";
    }
    const live = body.replace('"livemode": false,\n  "pending_webhooks"', '"livemode": true,\n  "pending_webhooks"');
    expect(live).not.toEqual(body);
    expect((await webhook(live)).status).toBe(400);

    expect(await db.providerEvent.count({ where: { eventId: "evt_env_1" } })).toBe(0);
    expect(await db.subscription.count({ where: { orgId: f.C.org.id } })).toBe(0);
  });

  it("records a paid fee invoice as one FeePayment, also when the same event arrives twice at once", async () => {
    const charge = await db.feeCharge.create({ data: { kind: "TRANSACTION", payerOrgId: f.A.org.id, amount: "1000.00", currency: "CZK", vatPct: "21.00" } });
    const event = {
      id: "evt_fee_paid_1",
      object: "event",
      type: "invoice.paid",
      livemode: false,
      data: { object: { id: "in_fee_1", object: "invoice", amount_paid: 100000, currency: "czk", metadata: { feeChargeId: charge.id }, parent: null } },
    };
    const body = JSON.stringify(event);
    const [a, b] = await Promise.all([webhook(body), webhook(body)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([(await a.json()).duplicate, (await b.json()).duplicate].sort()).toEqual([false, true]);
    const payments = await db.feePayment.findMany({ where: { feeChargeId: charge.id } });
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ providerEventId: "evt_fee_paid_1" });
    expect(payments[0].amount.toFixed(2)).toBe("1000.00");
  });

  it("cancels the firm's subscription when Stripe deletes it (the firm is back on FREE)", async () => {
    await db.subscription.create({
      data: { orgId: f.X.org.id, planCode: "PRO", period: "YEAR", status: "ACTIVE", currentPeriodEnd: new Date(Date.now() + 86_400_000), providerRef: "sub_cancel_me" },
    });
    const body = JSON.stringify({ id: "evt_sub_deleted_1", object: "event", type: "customer.subscription.deleted", livemode: false, data: { object: { id: "sub_cancel_me", object: "subscription" } } });
    expect((await webhook(body)).status).toBe(200);
    expect((await db.subscription.findUniqueOrThrow({ where: { orgId: f.X.org.id } })).status).toBe("CANCELED");
    expect(await db.auditLog.count({ where: { action: "subscription.canceled", entityId: f.X.org.id } })).toBe(1);
  });
});

// Fake Stripe at the HTTP boundary: a few REST endpoints with Stripe's documented behaviour. A POST
// with an Idempotency-Key it has seen returns the stored response; `searchLag` makes search return
// nothing, as Stripe search can for about a minute after a write.
function fakeStripe() {
  const objects: Record<string, Record<string, unknown>[]> = { customers: [], invoices: [], invoiceitems: [], checkout_sessions: [], portal_sessions: [] };
  const byKey = new Map<string, unknown>();
  const requests: { method: string; path: string; form: URLSearchParams; key: string | null }[] = [];
  const state = { searchLag: false };
  let n = 0;
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    expect(url.origin).toBe("https://api.stripe.com");
    expect(headers.get("authorization")).toBe("Bearer sk_test_debtoria");
    const form = new URLSearchParams(String(init?.body ?? ""));
    const key = headers.get("idempotency-key");
    requests.push({ method, path: url.pathname, form, key });
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (method === "POST" && key && byKey.has(key)) return json(byKey.get(key));

    const search = url.pathname.match(/^\/v1\/(customers|invoices)\/search$/);
    if (method === "GET" && search) {
      const m = url.searchParams.get("query")!.match(/^metadata\['(\w+)'\]:'([^']+)'$/)!;
      const found = state.searchLag ? [] : objects[search[1]].filter((o) => (o.metadata as Record<string, string>)[m[1]] === m[2]);
      return json({ object: "search_result", data: found });
    }
    const meta = Object.fromEntries([...form].filter(([k]) => k.startsWith("metadata[")).map(([k, v]) => [k.slice(9, -1), v]));
    const finalize = url.pathname.match(/^\/v1\/invoices\/(\w+)\/finalize$/);
    let created: Record<string, unknown> | undefined;
    if (finalize) {
      created = objects.invoices.find((o) => o.id === finalize[1])!;
      created.status = "open";
    } else {
      const make: Record<string, [string, () => Record<string, unknown>]> = {
        "/v1/customers": ["customers", () => ({ id: `cus_${++n}`, metadata: meta })],
        "/v1/invoices": ["invoices", () => ({ id: `in_${++n}`, status: "draft", customer: form.get("customer"), metadata: meta })],
        "/v1/invoiceitems": ["invoiceitems", () => ({ id: `ii_${++n}`, invoice: form.get("invoice"), amount: Number(form.get("amount")) })],
        "/v1/checkout/sessions": ["checkout_sessions", () => ({ id: `cs_test_${++n}`, url: `https://checkout.stripe.com/c/pay/cs_test_${n}` })],
        "/v1/billing_portal/sessions": ["portal_sessions", () => ({ id: `bps_${++n}`, url: `https://billing.stripe.com/p/session/test_${n}` })],
      };
      const route = make[url.pathname];
      if (!route) return new Response(JSON.stringify({ error: { message: "no such route" } }), { status: 404 });
      created = route[1]();
      objects[route[0]].push(created);
    }
    if (key) byKey.set(key, created);
    return json(created);
  };
  return { fetch, objects, requests, state };
}

function stripeWith(http: ReturnType<typeof fakeStripe>) {
  return new StripeBillingProvider({ secretKey: "sk_test_debtoria", webhookSecret: SECRET, appUrl: "https://app.test", fetch: http.fetch });
}

describe("Stripe adapter, HTTP mocked at the boundary (B03)", () => {
  const invoice = (feeChargeId: string, payerOrgId: string) => ({
    idempotencyKey: feeChargeId,
    payerOrgId,
    amount: "1000.00",
    currency: "CZK",
    vatPct: "21.00",
    description: "Debtoria COLLECT CZ-2026-000001",
  });

  it("issues one Stripe invoice per FeeCharge: a repeated request reuses the first result", async () => {
    const http = fakeStripe();
    const stripe = stripeWith(http);
    const first = await stripe.createInvoice(invoice("fc_1", f.A.org.id));
    const again = await stripe.createInvoice(invoice("fc_1", f.A.org.id));
    expect(again).toEqual(first);
    expect(http.objects.invoices).toHaveLength(1);
    expect(http.objects.invoices[0]).toMatchObject({ id: first.invoiceRef, status: "open", metadata: { feeChargeId: "fc_1" } });
    expect(http.objects.invoiceitems).toEqual([expect.objectContaining({ invoice: first.invoiceRef, amount: 100000 })]);
    expect(http.objects.customers).toEqual([expect.objectContaining({ metadata: { orgId: f.A.org.id } })]);
  });

  it("while Stripe search still lags, the repeat sends the same idempotency keys and gets the same invoice back", async () => {
    const http = fakeStripe();
    const stripe = stripeWith(http);
    const first = await stripe.createInvoice(invoice("fc_2", f.B.org.id));
    http.state.searchLag = true;
    const again = await stripe.createInvoice(invoice("fc_2", f.B.org.id));
    expect(again).toEqual(first);
    expect(http.objects.invoices).toHaveLength(1);
    expect(http.objects.customers).toHaveLength(1);
    const posts = http.requests.filter((r) => r.method === "POST");
    expect(posts.every((r) => r.key !== null)).toBe(true);
    expect(posts.slice(posts.length / 2).map((r) => r.key)).toEqual(posts.slice(0, posts.length / 2).map((r) => r.key));
  });

  it("checkout opens a Stripe Checkout session with the price from Plan.stripePriceIds; nothing is paid until the webhook", async () => {
    await db.plan.update({
      where: { code_environment: { code: "BUSINESS", environment: "sandbox" } },
      data: { stripePriceIds: { MONTH: "price_business_month", YEAR: "price_business_year" } },
    });
    const http = fakeStripe();
    const result = await checkout(f.C.user.id, f.C.org.id, "BUSINESS", "YEAR", "sandbox", stripeWith(http));
    expect(result).toEqual({ ok: true, redirectUrl: expect.stringMatching(/^https:\/\/checkout\.stripe\.com\//) });

    const session = http.requests.find((r) => r.path === "/v1/checkout/sessions")!;
    expect(Object.fromEntries(session.form)).toMatchObject({
      mode: "subscription",
      customer: http.objects.customers[0].id,
      "line_items[0][price]": "price_business_year",
      "line_items[0][quantity]": "1",
      "subscription_data[metadata][orgId]": f.C.org.id,
      "subscription_data[metadata][planCode]": "BUSINESS",
      "subscription_data[metadata][period]": "YEAR",
      success_url: "https://app.test/panel/tarif?result=CHECKOUT_PENDING",
    });
    expect(await db.subscription.count({ where: { orgId: f.C.org.id } })).toBe(0);
  });

  it("checkout of a plan without a Stripe price → BILLING_UNAVAILABLE, no session opened", async () => {
    const http = fakeStripe();
    expect(await checkout(f.C.user.id, f.C.org.id, "PRO", "MONTH", "sandbox", stripeWith(http))).toEqual({ ok: false, code: "BILLING_UNAVAILABLE" });
    expect(http.requests.filter((r) => r.path === "/v1/checkout/sessions")).toHaveLength(0);
  });

  it("opens the Stripe customer portal for the firm's own customer; a worker without plan rights gets no portal", async () => {
    const http = fakeStripe();
    const stripe = stripeWith(http);
    const result = await billingPortal(f.A.user.id, f.A.org.id, "sandbox", stripe);
    expect(result).toEqual({ ok: true, url: expect.stringMatching(/^https:\/\/billing\.stripe\.com\//) });
    const session = http.requests.find((r) => r.path === "/v1/billing_portal/sessions")!;
    expect(Object.fromEntries(session.form)).toEqual({ customer: http.objects.customers[0].id, return_url: "https://app.test/panel/tarif" });
    expect(http.objects.customers[0].metadata).toEqual({ orgId: f.A.org.id });

    expect(await billingPortal(f.A_w.user.id, f.A.org.id, "sandbox", stripe)).toMatchObject({ ok: false });
  });

  it("the fake has no portal → PORTAL_UNAVAILABLE", async () => {
    const { FakeBillingProvider } = await import("@/lib/providers/fakes/billing");
    expect(await billingPortal(f.A.user.id, f.A.org.id, "sandbox", new FakeBillingProvider())).toEqual({ ok: false, code: "PORTAL_UNAVAILABLE" });
  });
});

describe("billing provider selection (B03)", () => {
  it("PROVIDER_BILLING=stripe selects Stripe; anything else keeps the fake, which has no webhook route", async () => {
    expect(billingProvider().name).toBe("stripe");
    env.PROVIDER_BILLING = "fake";
    try {
      expect(billingProvider()).toBe(fakeBillingProvider);
      expect((await webhook(fixture)).status).toBe(404);
    } finally {
      env.PROVIDER_BILLING = "stripe";
    }
  });

  it("Stripe runs in test mode only: a live key is refused", () => {
    expect(() => new StripeBillingProvider({ secretKey: "sk_live_x", webhookSecret: SECRET, appUrl: "https://app.test" })).toThrow(/test-mode/);
  });

  it("refuses a signature older than five minutes (replay) or from another secret", async () => {
    const body = fixture.replace("__ORG_ID__", f.Y.org.id);
    expect((await webhook(body, signature(body, Math.floor(Date.now() / 1000) - 301))).status).toBe(400);
    expect((await webhook(body, signature(body, undefined, "whsec_other"))).status).toBe(400);
    expect((await webhook(body, "")).status).toBe(400);
    expect(await db.subscription.count({ where: { orgId: f.Y.org.id } })).toBe(0);
  });
});

describe("plan picker with Stripe (B03)", () => {
  async function renderTariff(userId: string, searchParams: Record<string, string> = {}): Promise<string> {
    const { default: TariffPage } = await import("@/app/[locale]/(panel)/panel/tarif/page");
    sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
    return renderToStaticMarkup(await TariffPage({ params: Promise.resolve({ locale: "cs" }), searchParams: Promise.resolve(searchParams) }));
  }

  it("after Stripe Checkout says the payment is being confirmed; a firm with a Stripe subscription gets the portal button", async () => {
    expect(await renderTariff(f.Z.user.id, { result: "CHECKOUT_PENDING" })).toContain("Platbu ověřujeme.");
    expect(await renderTariff(f.Z.user.id)).not.toContain("Spravovat platby a faktury");
    await db.subscription.create({
      data: { orgId: f.Z.org.id, planCode: "START", period: "MONTH", status: "ACTIVE", currentPeriodEnd: new Date(Date.now() + 86_400_000), providerRef: "sub_z" },
    });
    expect(await renderTariff(f.Z.user.id)).toContain("Spravovat platby a faktury");
  });
});
