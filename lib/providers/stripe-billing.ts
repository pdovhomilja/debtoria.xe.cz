import { createHmac, timingSafeEqual } from "node:crypto";
import type { BillingEvent, BillingProvider } from "@/lib/providers/types";

// Webhooks older than this are refused (Stripe's own libraries use 5 minutes against replays).
const TOLERANCE_S = 300;
const API = "https://api.stripe.com";
const API_VERSION = "2026-11-18.endive"; // pinned: the webhook endpoint must use the same version
// Fee invoices are sent for bank transfer; the due period is fixed until FeeSchedule.dueDays reaches the provider.
const INVOICE_DUE_DAYS = 14;

type StripeObject = { id: string; [k: string]: unknown };

// Stripe behind BillingProvider (B03), over its REST API with plain fetch. Test mode only for now:
// a live key is refused until production billing is opened (spec O15).
export class StripeBillingProvider implements BillingProvider {
  readonly name = "stripe";
  private readonly secretKey: string;
  private readonly webhookSecret: string;
  private readonly appUrl: string;
  private readonly fetch: typeof fetch;

  constructor(o: { secretKey: string; webhookSecret: string; appUrl: string; fetch?: typeof fetch }) {
    if (!o.secretKey.startsWith("sk_test_")) throw new Error("Stripe: test-mode key (sk_test_…) only");
    this.secretKey = o.secretKey;
    this.webhookSecret = o.webhookSecret;
    this.appUrl = o.appUrl;
    this.fetch = o.fetch ?? fetch;
  }

  // One REST call. POSTs carry an Idempotency-Key: Stripe answers a repeated key with the first result.
  private async call(method: "GET" | "POST", path: string, params: Record<string, string>, idempotencyKey?: string): Promise<StripeObject> {
    const query = new URLSearchParams(params).toString();
    const headers: Record<string, string> = { authorization: `Bearer ${this.secretKey}`, "stripe-version": API_VERSION };
    if (method === "POST") headers["content-type"] = "application/x-www-form-urlencoded";
    if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
    const res = await this.fetch(method === "GET" ? `${API}${path}?${query}` : `${API}${path}`, { method, headers, body: method === "POST" ? query : undefined });
    if (!res.ok) throw new Error(`Stripe ${method} ${path}: HTTP ${res.status}`);
    return (await res.json()) as StripeObject;
  }

  // First object whose metadata[key] = value. Search can lag a minute behind writes; the idempotency
  // keys of the create calls cover that window.
  private async find(kind: "customers" | "invoices", key: string, value: string): Promise<StripeObject | undefined> {
    const found = await this.call("GET", `/v1/${kind}/search`, { query: `metadata['${key}']:'${value}'` });
    return (found.data as StripeObject[])[0];
  }

  // The firm's Stripe customer (metadata orgId), created on first use.
  private async customer(orgId: string): Promise<string> {
    const known = await this.find("customers", "orgId", orgId);
    if (known) return known.id;
    return (await this.call("POST", "/v1/customers", { "metadata[orgId]": orgId }, `debtoria-customer-${orgId}`)).id;
  }

  // Stripe-Signature `t=<unix>,v1=<hex>[,v1=…]`: v1 = HMAC-SHA256(secret, `${t}.${body}`) of the raw body.
  parseWebhook(body: string, signatureHeader: string | null, now = Date.now()): BillingEvent | null {
    if (!signatureHeader) return null;
    const parts = signatureHeader.split(",").map((p) => p.split("=", 2));
    const t = Number(parts.find(([k]) => k === "t")?.[1]);
    if (!Number.isInteger(t) || Math.abs(now / 1000 - t) > TOLERANCE_S) return null;
    const expected = createHmac("sha256", this.webhookSecret).update(`${t}.${body}`).digest();
    const ok = parts.some(([k, v]) => k === "v1" && /^[0-9a-f]{64}$/.test(v ?? "") && timingSafeEqual(Buffer.from(v, "hex"), expected));
    return ok ? (JSON.parse(body) as BillingEvent) : null;
  }

  // One invoice per FeeCharge: found by metadata feeChargeId, else created with keys derived from it.
  // A draft left by an interrupted run is completed, not duplicated. VAT is in the metadata only:
  // tax rates wait for the billing entity's VAT status (spec O15).
  async createInvoice(i: Parameters<BillingProvider["createInvoice"]>[0]): Promise<{ invoiceRef: string }> {
    const key = i.idempotencyKey;
    let invoice = await this.find("invoices", "feeChargeId", key);
    if (invoice && invoice.status !== "draft") return { invoiceRef: invoice.id };
    const customer = await this.customer(i.payerOrgId);
    invoice ??= await this.call(
      "POST",
      "/v1/invoices",
      {
        customer,
        currency: i.currency.toLowerCase(),
        collection_method: "send_invoice",
        days_until_due: String(INVOICE_DUE_DAYS),
        description: i.description,
        "metadata[feeChargeId]": key,
        "metadata[vatPct]": i.vatPct,
      },
      `debtoria-invoice-${key}`,
    );
    const amount = String(Math.round(Number(i.amount) * 100)); // minor units (haléře)
    await this.call("POST", "/v1/invoiceitems", { customer, invoice: invoice.id, amount, currency: i.currency.toLowerCase(), description: i.description }, `debtoria-invoiceitem-${key}`);
    await this.call("POST", `/v1/invoices/${invoice.id}/finalize`, {}, `debtoria-finalize-${key}`);
    return { invoiceRef: invoice.id };
  }

  // A Stripe Checkout session for the plan's price of that period (Plan.stripePriceIds, never code).
  // The subscription carries orgId/planCode/period as metadata, which every invoice.paid repeats.
  // Return URLs have no locale: the proxy adds the visitor's.
  async checkout(i: Parameters<BillingProvider["checkout"]>[0]): Promise<{ paid: false; redirectUrl: string }> {
    const price = (i.stripePriceIds as Record<string, unknown> | null)?.[i.period];
    if (typeof price !== "string") throw new Error(`Stripe: plan ${i.planCode} has no price for ${i.period}`);
    const session = await this.call("POST", "/v1/checkout/sessions", {
      mode: "subscription",
      customer: await this.customer(i.orgId),
      client_reference_id: i.orgId,
      "line_items[0][price]": price,
      "line_items[0][quantity]": "1",
      "subscription_data[metadata][orgId]": i.orgId,
      "subscription_data[metadata][planCode]": i.planCode,
      "subscription_data[metadata][period]": i.period,
      success_url: `${this.appUrl}/panel/tarif?result=CHECKOUT_PENDING`,
      cancel_url: `${this.appUrl}/panel/tarif`,
    });
    return { paid: false, redirectUrl: String(session.url) };
  }

  // Stripe's customer portal for the firm's customer; back to the plan picker afterwards.
  async portal(i: { orgId: string }): Promise<{ url: string }> {
    const session = await this.call("POST", "/v1/billing_portal/sessions", { customer: await this.customer(i.orgId), return_url: `${this.appUrl}/panel/tarif` });
    return { url: String(session.url) };
  }
}
