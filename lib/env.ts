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
}).refine((e) => e.PROVIDER_BILLING !== "stripe" || (e.STRIPE_SECRET_KEY && e.STRIPE_WEBHOOK_SECRET), {
  message: "PROVIDER_BILLING=stripe needs STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET",
});

export const env = envSchema.parse(process.env);
