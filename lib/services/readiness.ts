import type { AppEnvironment, DocumentType, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx } from "@/lib/audit";
import type { PanelModule } from "@/lib/config";

// Production readiness (v1 spec §3 rule 3, §9, E04): what each module still lacks before it may act in
// production. One function answers both the admin page /admin/pripravenost and every production action
// (final deal confirmation, orders, checkout), so a refusal names exactly the items the page lists.
// Sandbox is always ready. An item is listed when it is missing, still TEST (template: PLACEHOLDER),
// a sandbox provider, or a module switched off.

type Client = Prisma.TransactionClient | typeof db;
export type ReadinessState = "MISSING" | "TEST" | "OFF";
export type ReadinessItem = { key: string; state: ReadinessState };

const PROVIDERS = { billing: ["PROVIDER_BILLING", "stripe"], email: ["PROVIDER_EMAIL", "smtp"], identity: ["PROVIDER_IDENTITY", "bankid"] } as const;
const RENDERER = ["PROVIDER_RENDERER", "gotenberg"] as const;

// What each module needs besides the shared items (plans, D5, D6, billing, e-mail, Bank iD).
const NEEDS: Record<PanelModule, { configs: string[]; feeSchedule?: "COLLECT" | "SELL"; templates: DocumentType[]; renderer?: true }> = {
  manage: { configs: [], templates: ["CLAIM_STATEMENT", "REMINDER", "PRESUIT_DRAFT", "LAWSUIT_DRAFT", "EVIDENCE_LIST"], renderer: true },
  collect: { configs: ["d1", "d2", "d3", "d4", "d7"], feeSchedule: "COLLECT", templates: ["AGENCY_MANDATE"] },
  sell: { configs: ["d1", "d2", "d3", "d7"], feeSchedule: "SELL", templates: ["ASSIGNMENT_CONTRACT", "ASSIGNMENT_NOTICE"] },
};
export const MODULES = Object.keys(NEEDS) as PanelModule[];

async function providerEnv(): Promise<Record<string, unknown>> {
  // Imported here so code that int tests reach in sandbox stays free of lib/env.
  return (await import("@/lib/env")).env as unknown as Record<string, unknown>;
}

// Everything that blocks one module in production, in a stable order.
export async function readiness(client: Client, module: PanelModule): Promise<ReadinessItem[]> {
  const need = NEEDS[module];
  const items: ReadinessItem[] = [];
  const configs = await client.config.findMany({ where: { environment: "production" }, select: { key: true, status: true, value: true } });
  const config = (key: string) => configs.find((c) => c.key === key);
  const status = (row: { status: string } | null | undefined): ReadinessState | null => (!row ? "MISSING" : row.status === "APPROVED" ? null : "TEST");
  const push = (key: string, state: ReadinessState | null) => state && items.push({ key, state });

  const modules = config("modules");
  const switchedOn = (modules?.value as Record<string, unknown> | undefined)?.[module] === true;
  push(`module:${module}`, status(modules) ?? (switchedOn ? null : "OFF"));
  for (const key of [...need.configs, "d5", "d6"]) push(`config:${key}`, status(config(key)));

  if (need.feeSchedule) {
    const version = (config("d1")?.value as { feeScheduleVersion?: Record<string, number> } | undefined)?.feeScheduleVersion?.[need.feeSchedule];
    const schedule = version
      ? await client.feeSchedule.findUnique({ where: { dealType_version_environment: { dealType: need.feeSchedule, version, environment: "production" } }, select: { status: true } })
      : null;
    push(`feeSchedule:${need.feeSchedule}`, status(schedule));
  }

  const plans = await client.plan.findMany({ where: { environment: "production", priceMonthly: { not: null } }, select: { code: true, status: true }, orderBy: { code: "asc" } });
  if (!plans.length) push("plan:*", "MISSING");
  for (const p of plans) push(`plan:${p.code}`, status(p));

  for (const type of need.templates) {
    const t = await client.documentTemplate.findFirst({ where: { type, countryCode: "CZ", language: "CS", active: true }, orderBy: { version: "desc" }, select: { status: true } });
    push(`template:${type}`, !t ? "MISSING" : t.status === "ATTORNEY_APPROVED" ? null : "TEST");
  }

  const env = await providerEnv();
  const providers: (readonly [string, string, string])[] = Object.entries(PROVIDERS).map(([name, [key, real]]) => [name, key, real] as const);
  if (need.renderer) providers.push(["renderer", ...RENDERER]);
  for (const [name, key, real] of providers) push(`provider:${name}`, env[key] === real ? null : "TEST");
  return items;
}

export type NotReady = { ok: false; code: "CONFIG_NOT_APPROVED"; missing: string[] };

// The gate every production action calls; pass the transaction when called inside one.
export async function productionGate(client: Client, module: PanelModule, environment: AppEnvironment): Promise<NotReady | null> {
  if (environment !== "production") return null;
  const items = await readiness(client, module);
  return items.length ? { ok: false, code: "CONFIG_NOT_APPROVED", missing: items.map((i) => i.key) } : null;
}

// O16: PRODAT stays off in production until an admin switches it on with a reason (audited either way).
// The switch is the `sell` flag of the environment's `modules` row; the row's own approval is not changed.
export async function setProdat(
  userId: string,
  enabled: boolean,
  reason: string,
  environment: AppEnvironment,
): Promise<{ ok: true; enabled: boolean } | { ok: false; code: "FORBIDDEN" | "REASON_REQUIRED" | "CONFIG_MISSING" }> {
  const admin = await db.user.count({ where: { id: userId, deletedAt: null, role: "ADMIN", mfaEnabled: true } });
  if (!admin) return { ok: false, code: "FORBIDDEN" };
  if (!reason.trim()) return { ok: false, code: "REASON_REQUIRED" };
  return db.$transaction(async (tx) => {
    const row = await tx.config.findUnique({ where: { key_environment: { key: "modules", environment } } });
    if (!row) return { ok: false as const, code: "CONFIG_MISSING" as const };
    await tx.config.update({ where: { id: row.id }, data: { value: { ...(row.value as Prisma.JsonObject), sell: enabled } } });
    await auditTx(tx, { actorId: userId, action: "prodat.switch", entityType: "Config", entityId: row.id, metadata: { enabled }, reason: reason.trim(), environment });
    return { ok: true as const, enabled };
  });
}
