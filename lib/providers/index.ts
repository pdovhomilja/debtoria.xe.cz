import { fakeSignatureProvider } from "@/lib/providers/fakes/signature";
import { fakeIdentityProvider } from "@/lib/providers/fakes/identity";
import { fakeScreeningProvider } from "@/lib/providers/fakes/screening";
import { fakeEmailProvider } from "@/lib/providers/fakes/email";
import { fakeDocumentRenderer } from "@/lib/providers/fakes/renderer";
import { fakeBillingProvider } from "@/lib/providers/fakes/billing";
import { StripeBillingProvider } from "@/lib/providers/stripe-billing";
import { GotenbergRenderer } from "@/lib/providers/gotenberg-renderer";
import { outboxEmailProvider } from "@/lib/providers/fakes/outbox-email";
import { SmtpEmailProvider } from "@/lib/providers/smtp-email";
import { fakeBankId } from "@/lib/providers/fakes/identity";
import { BankIdIdentityProvider } from "@/lib/providers/bankid-identity";
import { env } from "@/lib/env";
import type {
  BillingProvider,
  EmailProvider,
  IdentityProvider,
  SignatureProvider,
  KycProvider,
  ScreeningProvider,
  NotificationEmailProvider,
  DocumentRenderer,
} from "@/lib/providers/types";

export type { Storage } from "@/lib/providers/types";
export { storage } from "@/lib/providers/storage";

type ProviderSet = {
  signature: SignatureProvider;
  identity: KycProvider;
  screening: ScreeningProvider;
  email: NotificationEmailProvider;
  renderer: DocumentRenderer;
};

const fakes: ProviderSet = {
  signature: fakeSignatureProvider,
  identity: fakeIdentityProvider,
  screening: fakeScreeningProvider,
  email: fakeEmailProvider,
  renderer: fakeDocumentRenderer,
};

// Per-country router. MVP: every country resolves to the fakes; a real
// provider can be slotted in here per countryCode later.
const providersByCountry: Record<string, ProviderSet> = {
  CZ: fakes,
  SK: fakes,
};

// The renderer is chosen by env (PROVIDER_RENDERER), never by country; stored HTML stays the default (B07).
export function providers(countryCode: string): ProviderSet {
  const set = providersByCountry[countryCode] ?? fakes;
  if (env.PROVIDER_RENDERER !== "gotenberg") return set;
  return { ...set, renderer: new GotenbergRenderer({ url: env.GOTENBERG_URL! }) };
}

// Billing is chosen by env (PROVIDER_BILLING), never by country; the fake stays the default (B03).
let stripe: StripeBillingProvider | undefined;
export function billingProvider(): BillingProvider {
  if (env.PROVIDER_BILLING !== "stripe") return fakeBillingProvider;
  stripe ??= new StripeBillingProvider({ secretKey: env.STRIPE_SECRET_KEY!, webhookSecret: env.STRIPE_WEBHOOK_SECRET!, appUrl: env.APP_URL });
  return stripe;
}

// E-mail to debtors is chosen by env (PROVIDER_EMAIL), never by country; the DB outbox stays the default (B09).
let smtp: SmtpEmailProvider | undefined;
export function emailProvider(): EmailProvider {
  if (env.PROVIDER_EMAIL !== "smtp") return outboxEmailProvider;
  smtp ??= new SmtpEmailProvider({ url: env.SMTP_URL!, from: env.EMAIL_FROM! });
  return smtp;
}

// Person verification is chosen by env (PROVIDER_IDENTITY), never by country (E01): the sandbox issuer
// by default, Bank iD with "bankid". Production without Bank iD has none, so verification there is off.
let bankId: BankIdIdentityProvider | undefined;
export function identityProvider(): IdentityProvider | null {
  if (env.PROVIDER_IDENTITY !== "bankid") return env.APP_ENV === "sandbox" ? fakeBankId : null;
  bankId ??= new BankIdIdentityProvider({
    issuer: env.BANKID_ISSUER!,
    jwksUrl: env.BANKID_JWKS_URL!,
    clientId: env.BANKID_CLIENT_ID!,
    clientSecret: env.BANKID_CLIENT_SECRET!,
    scopes: env.BANKID_SCOPES!,
    redirectUri: new URL("/api/identity/callback", env.APP_URL).toString(),
    environment: env.APP_ENV,
  });
  return bankId;
}
