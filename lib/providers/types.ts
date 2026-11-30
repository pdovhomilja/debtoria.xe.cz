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

export type IdentityAnswer =
  | { kind: "TOKEN"; subject: string; nonce: string }
  | { kind: "REJECTED"; reason: string }
  | { kind: "OUTAGE"; reason: string }
  | { kind: "INVALID"; reason: "MALFORMED" | "BAD_SIGNATURE" | "BAD_ISSUER" | "BAD_AUDIENCE" | "EXPIRED" };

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

export interface PspProvider {
  createPaymentIntent(i: { caseId: string; amount: string; currency: string }): Promise<{
    externalRef: string;
    payUrl: string;
  }>;
  getPayment(externalRef: string): Promise<{ status: "PENDING" | "RECEIVED"; amount: string }>;
  confirm(externalRef: string): Promise<void>; // fake-only
}

// Billing (spec §8). A18 uses the fee invoice; B02 the plan checkout; webhooks come with B03.
export interface BillingProvider {
  readonly name: string;
  // One invoice per fee charge: the same idempotencyKey (FeeCharge.id) always returns the same invoice.
  createInvoice(i: {
    idempotencyKey: string;
    payerOrgId: string;
    amount: string;
    currency: string;
    vatPct: string;
    description: string;
  }): Promise<{ invoiceRef: string }>;
  // Pays one period of a plan for a firm. Resolves once paid; throws when the provider is unavailable.
  checkout(i: { orgId: string; planCode: string; period: "MONTH" | "YEAR"; amount: string; currency: string; vatPct: string }): Promise<{ providerRef: string }>;
}

export interface EmailProvider {
  send(i: { to: string; template: string; language: Locale; payload: Record<string, unknown> }): Promise<void>;
}

export interface DocumentRenderer {
  render(html: string): Promise<{ content: Buffer; contentType: string; ext: string }>;
}

export interface Storage {
  put(key: string, content: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<{ content: Buffer; contentType: string }>;
}
