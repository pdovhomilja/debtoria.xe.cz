import type { AppEnvironment } from "@prisma/client";
import type { Locale } from "@/lib/i18n/locales";

export interface SignatureProvider {
  createRequest(i: {
    documentId: string;
    signers: { role: string; userId?: string; name: string; email?: string }[];
  }): Promise<{ externalRef: string; signingUrl: string }>;
  getStatus(externalRef: string): Promise<"PENDING" | "SIGNED" | "REJECTED" | "EXPIRED" | "FAILED">;
  completeSignature(externalRef: string, signerRole: string): Promise<void>; // fake-only ceremony hook
  fetchSignedArtifact(externalRef: string): Promise<{ content: Buffer; contentType: string; validationReport: object }>;
}

// Legacy KYC/KYB + registry (per country). New person verification uses IdentityProvider below.
export interface KycProvider {
  verifyCompany(i: { countryCode: string; registryId: string; legalName: string }): Promise<{
    status: "VERIFIED" | "REJECTED";
    data: object;
  }>;
  verifyPerson(i: { name: string; email: string }): Promise<{ status: "VERIFIED" | "REJECTED"; data: object }>;
}

// OIDC login at an identity provider (Bank iD; sandbox issuer by default), selected by environment.
// Proves the natural person only; authority to act for a firm is a Representation (A06).
export type IdentityCallback = { state: string; code?: string; error?: string };

// Every answer is stamped with the environment of the provider that gave it (E01).
export type IdentityAnswer = { environment: AppEnvironment } & (
  | { kind: "TOKEN"; subject: string; nonce: string }
  | { kind: "REJECTED"; reason: string }
  | { kind: "OUTAGE"; reason: string }
  | { kind: "INVALID"; reason: "MALFORMED" | "BAD_SIGNATURE" | "BAD_ISSUER" | "BAD_AUDIENCE" | "EXPIRED" }
);

export interface IdentityProvider {
  readonly name: string;
  readonly environment: AppEnvironment;
  // Redirect URL of the login, plus the state and nonce the app stores (hashed) to check the answer.
  start(i: { uiLocale: string }): { url: string; state: string; nonce: string };
  // Exchanges the callback for an ID token and checks its signature, iss, aud and expiry.
  // State, nonce, environment and single use are the caller's checks.
  complete(callback: IdentityCallback): Promise<IdentityAnswer>;
}

export interface ScreeningProvider {
  screen(name: string): Promise<{ hit: boolean; lists: string[] }>;
}

// A provider webhook event whose signature was checked (B03). `livemode` false = test mode, which
// belongs to the sandbox environment only.
export type BillingEvent = { id: string; type: string; livemode: boolean; data: { object: Record<string, unknown> } };

// Billing (spec §8). A18 uses the fee invoice; B02 the plan checkout; B03 adds Stripe and webhooks.
export interface BillingProvider {
  readonly name: string;
  // Checks the webhook signature; null = not authentic (or too old). Providers without webhooks omit it.
  parseWebhook?(body: string, signatureHeader: string | null): BillingEvent | null;
  // One invoice per fee charge: the same idempotencyKey (FeeCharge.id) always returns the same invoice.
  createInvoice(i: {
    idempotencyKey: string;
    payerOrgId: string;
    amount: string;
    currency: string;
    vatPct: string;
    description: string;
  }): Promise<{ invoiceRef: string }>;
  // Pays one period of a plan for a firm: either paid at once (the fake) or a page the payer is sent
  // to, with the result arriving by webhook (Stripe). Throws when the provider is unavailable.
  // stripePriceIds = Plan.stripePriceIds ({ MONTH, YEAR }); providers without price IDs ignore it.
  checkout(i: {
    orgId: string;
    planCode: string;
    period: "MONTH" | "YEAR";
    amount: string;
    currency: string;
    vatPct: string;
    stripePriceIds: unknown;
  }): Promise<{ paid: true; providerRef: string } | { paid: false; redirectUrl: string }>;
  // The provider's self-service page for the firm (payment method, invoices, cancel). Optional.
  portal?(i: { orgId: string }): Promise<{ url: string }>;
}

// Notifications by template key (in-app twin rows); still the fake only.
export interface NotificationEmailProvider {
  send(i: { to: string; template: string; language: Locale; payload: Record<string, unknown> }): Promise<void>;
}

// A finished e-mail to a debtor (B09): the sandbox writes it to the DB outbox, SMTP sends it. The
// returned providerRef is the outbox row ID or the SMTP Message-ID. The same idempotencyKey must not
// produce a second outbox row; SMTP itself has no such guarantee (the Dispatch row is the guard).
export type EmailMessage = {
  to: string;
  subject: string;
  text: string;
  attachments: { filename: string; content: Buffer; contentType: string }[];
  idempotencyKey: string;
};

export interface EmailProvider {
  readonly name: string;
  send(m: EmailMessage): Promise<{ providerRef: string }>;
}

export interface DocumentRenderer {
  render(html: string): Promise<{ content: Buffer; contentType: string; ext: string }>;
}

export interface Storage {
  put(key: string, content: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<{ content: Buffer; contentType: string }>;
}

// A text message to a debtor (B12). Sandbox only in v1: no SMS provider is chosen, production SMS is
// off (spec §8). The returned providerRef ties the later delivery receipt to the Dispatch row.
export type SmsMessage = { to: string; text: string; idempotencyKey: string };

// A provider's delivery receipt; providers send it again on retries, so it must be safe to replay.
export type SmsReceipt = { providerRef: string; status: "DELIVERED" | "UNDELIVERED" };

export interface SmsProvider {
  readonly name: string;
  send(m: SmsMessage): Promise<{ providerRef: string }>;
}
