import { z } from "zod";
import type { AppEnvironment } from "@prisma/client";
import { db } from "@/lib/db";

// One schema per config key (v1 spec §9). Later tickets add their keys here.
const schemas = {
  // D1 fee (spec §9): the FeeSchedule version a new deal version uses, per deal type.
  d1: z.object({ feeScheduleVersion: z.object({ COLLECT: z.number().int().positive(), SELL: z.number().int().positive() }) }),
  // D2 binding moment and completion (spec §9): what the handover (U3) needs before rights activate.
  d2: z.object({
    bindingMoment: z.enum(["SECOND_APPROVAL"]),
    feePaidBeforeU3: z.boolean(),
    purchasePriceBeforeU3: z.boolean(),
    contractSignature: z.enum(["SANDBOX_QES", "SIGNED_UPLOAD"]),
    completionVerifiedBy: z.enum(["SUPPORT"]),
  }),
  d4: z.object({
    minManageStage: z.enum(["LAWSUIT_DRAFTED", "ACTIVE"]).nullable(),
    allowOnClientInstruction: z.boolean(),
    manualAgencyCheck: z.boolean(),
  }),
  // D3 disclosure (spec §9): longest U1 grant, when the parties are revealed, what the handover holds.
  d3: z.object({
    u1MaxDays: z.number().int().positive(),
    revealPartiesAt: z.enum(["U2_CONFIRMATION", "NEVER"]),
    handoverPackage: z.enum(["LISTED_DOCS_ONLY"]),
  }),
  // D7 cancellation and retention (spec §9): after AGREED only support cancels, with a reason; no deletion while retention is null.
  d7: z.object({ cancelAfterAgreed: z.enum(["SUPPORT_WITH_REASON"]), retention: z.null() }),
  // D5 channels (spec §9, B12): a package unit is used when the SMS provider accepts the message.
  // debtorChannels is seeded with the row but read by no code yet.
  d5: z.object({ smsConsumeOn: z.enum(["ACCEPTED"]) }),
  // D6 tiers (spec §9, B02): days a firm keeps working after its paid period ends unpaid, then READ_ONLY.
  // packages (B12): what a firm on a paid plan may order; units used within validDays of the order.
  d6: z.object({
    graceDays: z.number().int().min(0),
    packages: z
      .array(
        z.object({
          code: z.string().min(1),
          units: z.number().int().positive(),
          validDays: z.number().int().positive(),
          price: z.string().regex(/^\d+\.\d{2}$/),
          currency: z.string().length(3),
          vatPct: z.string().regex(/^\d+\.\d{2}$/),
        }),
      )
      .default([]),
    // One-off working drafts for a plan that does not include them (B13): docType = DocumentTemplate type.
    documents: z
      .array(
        z.object({
          docType: z.string().min(1),
          price: z.string().regex(/^\d+\.\d{2}$/),
          currency: z.string().length(3),
          vatPct: z.string().regex(/^\d+\.\d{2}$/),
        }),
      )
      .default([]),
    // Paid listing ad "Zvýraznit" on a SELL offer (D01): one price; missing = the ad cannot be ordered.
    listingAd: z
      .object({
        price: z.string().regex(/^\d+\.\d{2}$/),
        currency: z.string().length(3),
        vatPct: z.string().regex(/^\d+\.\d{2}$/),
      })
      .nullable()
      .default(null),
  }),
  // Panel sections SPRAVOVAT / VYMÁHAT / PRODAT; off = "Připravujeme" and FEATURE_DISABLED.
  modules: z.object({ manage: z.boolean(), collect: z.boolean(), sell: z.boolean() }),
};

export type ConfigKey = keyof typeof schemas;
export type ConfigValue<K extends ConfigKey> = z.infer<(typeof schemas)[K]>;

export class ConfigMissing extends Error {
  constructor(key: string, environment: AppEnvironment) {
    super(`Config ${key} is missing for ${environment}`);
    this.name = "ConfigMissing";
  }
}

export class ConfigNotApproved extends Error {
  constructor(key: string) {
    super(`Config ${key} is not APPROVED for production`);
    this.name = "ConfigNotApproved";
  }
}

// Production fails closed: only an APPROVED row counts there. Sandbox accepts TEST rows.
export async function getConfig<K extends ConfigKey>(
  key: K,
  environment: AppEnvironment,
): Promise<ConfigValue<K>> {
  const row = await db.config.findUnique({ where: { key_environment: { key, environment } } });
  if (!row) throw new ConfigMissing(key, environment);
  if (environment === "production" && row.status !== "APPROVED") throw new ConfigNotApproved(key);
  return schemas[key].parse(row.value) as ConfigValue<K>;
}

export type PanelModule = keyof ConfigValue<"modules">;

// A module counts as on only when its config row can be read; missing or unapproved = off.
export async function moduleEnabled(module: PanelModule, environment: AppEnvironment): Promise<boolean> {
  try {
    return (await getConfig("modules", environment))[module];
  } catch (e) {
    if (e instanceof ConfigMissing || e instanceof ConfigNotApproved) return false;
    throw e;
  }
}

export type ModuleResult<T> = { ok: true; value: T } | { ok: false; code: "FEATURE_DISABLED" };

// Every server action of a panel module runs through this gate.
export async function withModule<T>(
  module: PanelModule,
  environment: AppEnvironment,
  action: () => Promise<T>,
): Promise<ModuleResult<T>> {
  if (!(await moduleEnabled(module, environment))) return { ok: false, code: "FEATURE_DISABLED" };
  return { ok: true, value: await action() };
}
