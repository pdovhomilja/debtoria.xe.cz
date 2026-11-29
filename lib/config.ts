import { z } from "zod";
import type { AppEnvironment } from "@prisma/client";
import { db } from "@/lib/db";

// One schema per config key (v1 spec §9). Later tickets add their keys here.
const schemas = {
  d4: z.object({
    minManageStage: z.enum(["LAWSUIT_DRAFTED", "ACTIVE"]).nullable(),
    allowOnClientInstruction: z.boolean(),
    manualAgencyCheck: z.boolean(),
  }),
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
