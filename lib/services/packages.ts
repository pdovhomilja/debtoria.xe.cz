import type { AppEnvironment, ManageStage, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { productionGate, type NotReady } from "@/lib/services/readiness";
import { auditTx } from "@/lib/audit";
import { ConfigMissing, ConfigNotApproved, getConfig, type ConfigValue } from "@/lib/config";
import { sha256hex } from "@/lib/ids";
import { fakeSmsProvider } from "@/lib/providers/fakes/sms";
import type { SmsProvider, SmsReceipt } from "@/lib/providers/types";
import { guardAudited, type GuardFailure } from "@/lib/services/guard";
import { billingState, graceDays } from "@/lib/services/subscriptions";
import { caseInterest, pragueToday } from "@/lib/services/interest";
import { fmtMoney } from "@/lib/i18n/format";

// Paid packages (B12, spec §5, §9 D5/D6): a firm on a paid plan orders a package (Order → FeeCharge
// PACKAGE → PackageBalance); each SMS the provider accepts uses one unit (PackageUsage, one per
// Dispatch). Nothing is bought automatically: an empty or expired package stops the sending.
// Notifications and debtor e-mails never touch packages.

type PackageOffer = ConfigValue<"d6">["packages"][number];

const DAY = 86_400_000;
const CLOSED: ManageStage[] = ["PAID", "WRITTEN_OFF", "SOLD", "LEGACY"];

async function readConfig<K extends "d5" | "d6">(key: K, environment: AppEnvironment): Promise<ConfigValue<K> | null> {
  try {
    return await getConfig(key, environment);
  } catch (e) {
    if (e instanceof ConfigMissing || e instanceof ConfigNotApproved) return null;
    throw e;
  }
}

// The firm's packages, soonest expiry first, with the units left on each.
export async function balancesOf(client: Prisma.TransactionClient, orgId: string) {
  const rows = await client.packageBalance.findMany({
    where: { orgId },
    orderBy: { validUntil: "asc" },
    select: { id: true, packageCode: true, unitsTotal: true, validUntil: true, _count: { select: { usages: true } } },
  });
  return rows.map((r) => ({ id: r.id, packageCode: r.packageCode, unitsTotal: r.unitsTotal, validUntil: r.validUntil, used: r._count.usages, left: r.unitsTotal - r._count.usages }));
}

type OrderResult =
  | { ok: true; orderId: string; replay?: true }
  | NotReady
  | GuardFailure
  | { ok: false; code: "PACKAGE_NOT_AVAILABLE" } // unknown code, or no readable price list (TEST in production)
  | { ok: false; code: "PLAN_REQUIRED" } // FREE has no packages (O1)
  | { ok: false; code: "READ_ONLY" }
  | { ok: false; code: "NO_PLAN" };

// The acting person orders a package for the firm (binding, like a plan). The idempotency key comes
// from the rendered form: a double click makes one Order, one FeeCharge and one PackageBalance.
export async function orderPackage(
  userId: string | null,
  orgId: string,
  packageCode: string,
  idempotencyKey: string,
  environment: AppEnvironment,
): Promise<OrderResult> {
  const allowed = await guardAudited(userId, "order.place", { kind: "org", orgId }, environment);
  if (!allowed.ok) return allowed;
  const offer = (await readConfig("d6", environment))?.packages.find((p) => p.code === packageCode);
  if (!offer) return { ok: false, code: "PACKAGE_NOT_AVAILABLE" };
  const notReady = await productionGate(db, "manage", environment);
  if (notReady) return notReady;
  const grace = await graceDays(environment);

  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${orgId} FOR UPDATE`;
    const seen = await tx.order.findUnique({ where: { idempotencyKey }, select: { id: true, orgId: true } });
    if (seen) return seen.orgId === orgId ? { ok: true as const, orderId: seen.id, replay: true as const } : { ok: false as const, code: "NOT_FOUND" as const };
    const state = await billingState(tx, orgId, environment, grace);
    if (!state.ok) return state;
    if (state.value.status === "FREE") return { ok: false as const, code: "PLAN_REQUIRED" as const };
    if (state.value.status === "READ_ONLY") return { ok: false as const, code: "READ_ONLY" as const };

    const now = new Date();
    const validUntil = new Date(now.getTime() + offer.validDays * DAY);
    const order = await tx.order.create({
      data: { orgId, kind: "PACKAGE", ref: offer.code, priceSnapshot: offer, confirmedById: allowed.actor.userId, confirmedAt: now, idempotencyKey },
      select: { id: true },
    });
    const charge = await tx.feeCharge.create({
      data: { kind: "PACKAGE", orderId: order.id, payerOrgId: orgId, amount: offer.price, currency: offer.currency, vatPct: offer.vatPct },
      select: { id: true },
    });
    const balance = await tx.packageBalance.create({ data: { orgId, packageCode: offer.code, unitsTotal: offer.units, validUntil, orderId: order.id }, select: { id: true } });
    await auditTx(tx, {
      actorId: allowed.actor.userId,
      action: "package.ordered",
      entityType: "Order",
      entityId: order.id,
      environment,
      ...allowed.acting,
      metadata: { packageCode: offer.code, units: offer.units, validUntil: validUntil.toISOString(), feeChargeId: charge.id, packageBalanceId: balance.id },
    });
    return { ok: true as const, orderId: order.id };
  });
}

type SmsResult =
  | { ok: true; dispatchId: string; replay?: true }
  | { ok: false; code: "SMS_OFF" } // production, or no readable D5 config
  | { ok: false; code: "NOT_FOUND" | "NOT_SENDABLE" | "NO_RECIPIENT" | "DISPUTED" | "READ_ONLY" | "NO_PLAN" }
  | { ok: false; code: "PAID" | "CASE_CLOSED" | "MISSING_REPO_RATE" } // nothing (or no computable amount) to ask for
  | { ok: false; code: "PACKAGE_REQUIRED" | "PACKAGE_EXPIRED" | "PACKAGE_EXHAUSTED" }
  | { ok: false; code: "SENDING" | "SEND_FAILED" };

// An automatic SMS reminder to the debtor (paid automation; B11's jobs call it, no user click). The
// first call writes a QUEUED Dispatch under the Case → Organization locks, after checking that a
// valid package has a unit left once the firm's other in-flight SMS are counted (no overdraft under
// parallel sends). Under the same lock it re-checks the case: closed or a balance of 0 sends nothing,
// otherwise the text carries the balance as of today (B11: a partial payment lowers the next message). The provider runs outside the transaction; when it accepts, the Dispatch becomes
// ACCEPTED and one PackageUsage is written for it (Config.d5.smsConsumeOn). A repeat with the same key
// sends nothing and reports the first outcome.
export async function sendAutomaticSms(
  versionId: string,
  idempotencyKey: string,
  environment: AppEnvironment,
  sms: SmsProvider = fakeSmsProvider,
): Promise<SmsResult> {
  // No SMS provider is chosen for v1: production SMS is off (spec §8, C8).
  if (environment === "production" || !(await readConfig("d5", environment))) return { ok: false, code: "SMS_OFF" };
  const v = await db.documentVersion.findFirst({
    where: { id: versionId, case: { deletedAt: null } },
    select: { caseId: true, docType: true, supersededAt: true, case: { select: { ownerOrgId: true } } },
  });
  if (!v) return { ok: false, code: "NOT_FOUND" };
  if (v.docType !== "reminder" || v.supersededAt) return { ok: false, code: "NOT_SENDABLE" };
  const orgId = v.case.ownerOrgId;
  const grace = await graceDays(environment);

  const queued = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "Case" WHERE id = ${v.caseId} FOR UPDATE`;
    await tx.$queryRaw`SELECT 1 FROM "Organization" WHERE id = ${orgId} FOR UPDATE`;
    const seen = await tx.dispatch.findUnique({ where: { idempotencyKey }, select: { id: true, documentVersionId: true, status: true } });
    if (seen) {
      if (seen.documentVersionId !== versionId) return { ok: false as const, code: "NOT_FOUND" as const };
      if (seen.status === "QUEUED") return { ok: false as const, code: "SENDING" as const };
      if (seen.status === "FAILED") return { ok: false as const, code: "SEND_FAILED" as const };
      return { ok: true as const, dispatchId: seen.id, replay: true as const };
    }
    const c = await tx.case.findUniqueOrThrow({
      where: { id: v.caseId },
      select: { reference: true, currency: true, manageStage: true, disputeState: true, debtor: { select: { phone: true } } },
    });
    if (CLOSED.includes(c.manageStage)) return { ok: false as const, code: "CASE_CLOSED" as const };
    const owed = await caseInterest(tx, v.caseId, pragueToday());
    if (!owed.ok) return { ok: false as const, code: "MISSING_REPO_RATE" as const };
    if (owed.balance.total === 0) return { ok: false as const, code: "PAID" as const };
    if (c.disputeState === "DISPUTED") return { ok: false as const, code: "DISPUTED" as const };
    if (!c.debtor.phone) return { ok: false as const, code: "NO_RECIPIENT" as const };
    const state = await billingState(tx, orgId, environment, grace);
    if (!state.ok) return state;
    if (state.value.status === "READ_ONLY") return { ok: false as const, code: "READ_ONLY" as const };

    const now = new Date();
    const balances = await balancesOf(tx, orgId);
    if (balances.length === 0) return { ok: false as const, code: "PACKAGE_REQUIRED" as const };
    const valid = balances.filter((b) => b.validUntil > now);
    if (valid.length === 0) return { ok: false as const, code: "PACKAGE_EXPIRED" as const };
    const inFlight = await tx.dispatch.count({ where: { channel: "SMS", status: "QUEUED", documentVersion: { case: { ownerOrgId: orgId } } } });
    if (valid.reduce((sum, b) => sum + b.left, 0) - inFlight <= 0) return { ok: false as const, code: "PACKAGE_EXHAUSTED" as const };

    const amount = fmtMoney(owed.balance.total / 100, c.currency, "cs").replace(/\s/g, " ");
    const text = `Debtoria: upomínka k pohledávce ${c.reference}, dlužná částka ${amount}. Prosíme o úhradu, platební údaje jsou v upomínce.`;
    const row = await tx.dispatch.create({
      data: { documentVersionId: versionId, channel: "SMS", recipient: c.debtor.phone, contentSha256: sha256hex(Buffer.from(text)), status: "QUEUED", idempotencyKey },
      select: { id: true },
    });
    await auditTx(tx, { action: "sms.queued", entityType: "Dispatch", entityId: row.id, environment, actingForOrgId: orgId, metadata: { caseId: v.caseId, documentVersionId: versionId, provider: sms.name } });
    return { ok: true as const, dispatchId: row.id, to: c.debtor.phone, text, queuedAt: now };
  });
  if (!queued.ok || "replay" in queued) return queued;

  let providerRef: string | null = null;
  try {
    ({ providerRef } = await sms.send({ to: queued.to, text: queued.text, idempotencyKey }));
  } catch (e) {
    console.error(`[sms] ${sms.name} send failed for ${queued.dispatchId}: ${(e as Error).name}`);
  }

  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "Organization" WHERE id = ${orgId} FOR UPDATE`;
    await tx.dispatch.update({ where: { id: queued.dispatchId }, data: providerRef ? { status: "ACCEPTED", providerRef } : { status: "FAILED" } });
    // The unit goes to the soonest-expiring package that was valid when the SMS was queued; the
    // reservation above guarantees one has a unit left.
    let packageBalanceId: string | undefined;
    if (providerRef) {
      packageBalanceId = (await balancesOf(tx, orgId)).find((b) => b.left > 0 && b.validUntil > queued.queuedAt)!.id;
      await tx.packageUsage.create({ data: { packageBalanceId, dispatchId: queued.dispatchId } });
    }
    await auditTx(tx, {
      action: providerRef ? "sms.sent" : "sms.failed",
      entityType: "Dispatch",
      entityId: queued.dispatchId,
      environment,
      actingForOrgId: orgId,
      metadata: { caseId: v.caseId, documentVersionId: versionId, provider: sms.name, ...(packageBalanceId && { packageBalanceId }) },
    });
  });
  return providerRef ? { ok: true, dispatchId: queued.dispatchId } : { ok: false, code: "SEND_FAILED" };
}

// The provider's delivery receipt for an accepted SMS: ACCEPTED → DELIVERED (or BOUNCED). A replay
// changes nothing; the unit was used on acceptance, so a receipt never touches packages.
export async function recordSmsReceipt(receipt: SmsReceipt, environment: AppEnvironment): Promise<{ ok: true } | { ok: false; code: "NOT_FOUND" }> {
  return db.$transaction(async (tx) => {
    const d = await tx.dispatch.findFirst({ where: { channel: "SMS", providerRef: receipt.providerRef }, select: { id: true } });
    if (!d) return { ok: false as const, code: "NOT_FOUND" as const };
    const status = receipt.status === "DELIVERED" ? "DELIVERED" : "BOUNCED";
    const changed = await tx.dispatch.updateMany({ where: { id: d.id, status: "ACCEPTED" }, data: { status } });
    if (changed.count === 1) await auditTx(tx, { action: "sms.receipt", entityType: "Dispatch", entityId: d.id, environment, metadata: { status } });
    return { ok: true as const };
  });
}

export type PackageView = {
  offers: PackageOffer[];
  priceListStatus: "TEST" | "APPROVED" | null;
  balances: { id: string; packageCode: string; unitsTotal: number; used: number; left: number; validUntil: Date; state: "ACTIVE" | "EXHAUSTED" | "EXPIRED" }[];
};

// The Balíčky page: packages the firm may order and its balances. The caller passes the firm of the
// signed-in user (requireCreditorOrg).
export async function readPackages(orgId: string, environment: AppEnvironment): Promise<PackageView> {
  const d6 = await readConfig("d6", environment);
  const row = d6 ? await db.config.findUnique({ where: { key_environment: { key: "d6", environment } }, select: { status: true } }) : null;
  const now = new Date();
  const balances = (await balancesOf(db, orgId)).reverse().map((b) => ({ ...b, state: b.validUntil <= now ? ("EXPIRED" as const) : b.left <= 0 ? ("EXHAUSTED" as const) : ("ACTIVE" as const) }));
  return { offers: d6?.packages ?? [], priceListStatus: row?.status ?? null, balances };
}
