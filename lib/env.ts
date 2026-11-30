import { z } from "zod";

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  SESSION_SECRET: z.string().min(1),
  MINIO_ENDPOINT: z.string().min(1),
  MINIO_PORT: z.coerce.number(),
  MINIO_ACCESS_KEY: z.string().min(1),
  MINIO_SECRET_KEY: z.string().min(1),
  MINIO_BUCKET: z.string().min(1),
  APP_URL: z.string().min(1),
  APP_ENV: z.enum(["sandbox", "production"]).default("sandbox"),
  // Billing provider (B03): the fake by default; "stripe" needs both Stripe keys (test mode only for now).
  PROVIDER_BILLING: z.enum(["fake", "stripe"]).default("fake"),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  // Document renderer (B07): stored HTML by default; "gotenberg" renders PDFs and needs GOTENBERG_URL.
  PROVIDER_RENDERER: z.enum(["html", "gotenberg"]).default("html"),
  GOTENBERG_URL: z.string().optional(),
  // E-mail to debtors (B09): the DB outbox by default; "smtp" sends through SMTP_URL from EMAIL_FROM.
  PROVIDER_EMAIL: z.enum(["outbox", "smtp"]).default("outbox"),
  SMTP_URL: z.string().optional(),
  EMAIL_FROM: z.string().optional(),
  // Bounce webhook (E02): the provider's signing secret (whsec_…); unset = /api/email/bounce accepts nothing.
  EMAIL_WEBHOOK_SECRET: z.string().optional(),
  // Scheduler (B11): the secret the cron task sends in x-cron-secret; unset = /api/cron/tick runs nothing.
  CRON_SECRET: z.string().min(16).optional(),
  // Person verification (E01): the sandbox issuer by default; "bankid" needs the Bank iD client below.
  PROVIDER_IDENTITY: z.enum(["sandbox", "bankid"]).default("sandbox"),
  BANKID_ISSUER: z.string().optional(),
  BANKID_JWKS_URL: z.string().optional(),
  BANKID_CLIENT_ID: z.string().optional(),
  BANKID_CLIENT_SECRET: z.string().optional(),
  BANKID_SCOPES: z.string().optional(),
}).refine((e) => e.PROVIDER_BILLING !== "stripe" || (e.STRIPE_SECRET_KEY && e.STRIPE_WEBHOOK_SECRET), {
  message: "PROVIDER_BILLING=stripe needs STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET",
}).refine((e) => e.PROVIDER_RENDERER !== "gotenberg" || e.GOTENBERG_URL, {
  message: "PROVIDER_RENDERER=gotenberg needs GOTENBERG_URL",
}).refine((e) => e.PROVIDER_EMAIL !== "smtp" || (e.SMTP_URL && e.EMAIL_FROM), {
  message: "PROVIDER_EMAIL=smtp needs SMTP_URL and EMAIL_FROM",
}).refine(
  (e) =>
    e.PROVIDER_IDENTITY !== "bankid" ||
    (e.BANKID_ISSUER && e.BANKID_JWKS_URL && e.BANKID_CLIENT_ID && e.BANKID_CLIENT_SECRET && e.BANKID_SCOPES),
  { message: "PROVIDER_IDENTITY=bankid needs BANKID_ISSUER, BANKID_JWKS_URL, BANKID_CLIENT_ID, BANKID_CLIENT_SECRET and BANKID_SCOPES" },
);

export const env = envSchema.parse(process.env);
