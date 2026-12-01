import type { AppEnvironment, BillingPeriod, Plan, Prisma, Subscription } from "@prisma/client";
import { db } from "@/lib/db";
import { productionGate, type NotReady } from "@/lib/services/readiness";
import { auditTx } from "@/lib/audit";
import { ConfigMissing, ConfigNotApproved, getConfig } from "@/lib/config";
import { effectiveStatus, slotPeriod, type BillingStatus } from "@/lib/domain/slots";
import { guardAudited, type GuardFailure } from "@/lib/services/guard";
import { fakeBillingProvider } from "@/lib/providers/fakes/billing";
import type { BillingProvider } from "@/lib/providers/types";

// Plans and subscriptions (B02, spec §5–§6, §9 D6). A firm without a subscription (or with a canceled
// one) is on FREE. Plans are DB rows per environment; their status TEST|APPROVED only gates checkout.

// Config.d6.graceDays; unreadable (missing, or TEST in production) = 0: an unpaid firm goes read-only at once.
export async function graceDays(environment: AppEnvironment): Promise<number> {
  try {
    return (await getConfig("d6", environment)).graceDays;
  } catch (e) {
    if (e instanceof ConfigMissing || e instanceof ConfigNotApproved) return 0;
    throw e;
  }
}

export type BillingState = {
  plan: Plan;
  subscription: Subscription | null;
  status: BillingStatus;
  period: string; // slot month, YYYY-MM Europe/Prague
  used: number; // slots used this month
  limit: number | null;
};

// The firm's plan, effective status and slots used this month. Takes the transaction client so the
// activation reads it under its locks (never the global db inside a transaction).
export async function billingState(
  client: Prisma.TransactionClient,
  orgId: string,
  environment: AppEnvironment,
  grace: number,
  now = new Date(),
): Promise<{ ok: true; value: BillingState } | { ok: false; code: "NO_PLAN" }> {
  const subscription = await client.subscription.findUnique({ where: { orgId } });
  const status = effectiveStatus(subscription, grace, now);
  const code = status === "FREE" ? "FREE" : subscription!.planCode;
  const plan = await client.plan.findUnique({ where: { code_environment: { code, environment } } });
  if (!plan) return { ok: false, code: "NO_PLAN" };
  const period = slotPeriod(now);
  const used = await client.caseSlot.count({ where: { orgId, period } });
  return { ok: true, value: { plan, subscription, status, period, used, limit: plan.monthlyCaseLimit } };
}

// Every plan of the environment, cheapest first, "na dotaz" last (plan picker and the public landing price list).
export async function listPlans(environment: AppEnvironment): Promise<Plan[]> {
  const plans = await db.plan.findMany({ where: { environment } });
  return plans.sort((a, b) => (a.priceMonthly === null ? 1 : 0) - (b.priceMonthly === null ? 1 : 0) || Number(a.priceMonthly) - Number(b.priceMonthly));
}

// The plan picker: every plan of the environment and the firm's state.
// The caller passes the firm of the signed-in user (requireCreditorOrg).
export async function readTariff(orgId: string, environment: AppEnvironment): Promise<{ plans: Plan[]; state: BillingState | null }> {
  const grace = await graceDays(environment);
  const plans = await listPlans(environment);
  const state = await billingState(db, orgId, environment, grace);
  return { plans, state: state.ok ? state.value : null };
}

type PlanRefusal = { ok: false; code: "NOT_FOUND" | "NO_SELF_CHECKOUT" | "PLAN_NOT_APPROVED" };

// A plan a firm may pick itself: priced above zero (not FREE, not ENTERPRISE "na dotaz"), and APPROVED
// in production (TEST rows are a safety switch, spec §9).
async function choosable(code: string, environment: AppEnvironment): Promise<{ ok: true; plan: Plan } | PlanRefusal> {
  const plan = await db.plan.findUnique({ where: { code_environment: { code, environment } } });
  if (!plan) return { ok: false, code: "NOT_FOUND" };
  if (plan.priceMonthly === null || plan.priceYearly === null || plan.priceMonthly.lte(0)) return { ok: false, code: "NO_SELF_CHECKOUT" };
  if (environment === "production" && plan.status !== "APPROVED") return { ok: false, code: "PLAN_NOT_APPROVED" };
  return { ok: true, plan };
}

const DAY = 86_400_000;

// A free trial of a paid plan (trialDays, 14 by default), once per firm: only a firm that never had a subscription.
export async function startTrial(
  userId: string | null,
  orgId: string,
  planCode: string,
  period: BillingPeriod,
  environment: AppEnvironment,
): Promise<{ ok: true } | GuardFailure | PlanRefusal | { ok: false; code: "TRIAL_USED" }> {
  const allowed = await guardAudited(userId, "plan.choose", { kind: "org", orgId }, environment);
  if (!allowed.ok) return allowed;
  const picked = await choosable(planCode, environment);
  if (!picked.ok) return picked;
  if (picked.plan.trialDays <= 0) return { ok: false, code: "NO_SELF_CHECKOUT" };

  const trialEndsAt = new Date(Date.now() + picked.plan.trialDays * DAY);
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${orgId} FOR UPDATE`;
    if (await tx.subscription.findUnique({ where: { orgId } })) return { ok: false as const, code: "TRIAL_USED" as const };
    await tx.subscription.create({ data: { orgId, planCode, period, status: "TRIALING", trialEndsAt, currentPeriodEnd: trialEndsAt } });
    await auditTx(tx, {
      actorId: allowed.actor.userId,
      action: "subscription.trial",
      entityType: "Organization",
      entityId: orgId,
      environment,
      ...allowed.acting,
      metadata: { planCode, period, trialEndsAt: trialEndsAt.toISOString() },
    });
    return { ok: true as const };
  });
}

// Pays one month or year of a plan through the billing provider (the fake by default; Stripe answers
// with a redirect and activates the plan by webhook, lib/services/billing-events.ts).
// Paid = ACTIVE until now + the period, which also lifts PAST_DUE and READ_ONLY. Mid-period plan
// changes are not prorated (R02): the new period starts now.
export async function checkout(
  userId: string | null,
  orgId: string,
  planCode: string,
  period: BillingPeriod,
  environment: AppEnvironment,
  billing: BillingProvider = fakeBillingProvider,
): Promise<{ ok: true; redirectUrl?: string } | GuardFailure | PlanRefusal | NotReady | { ok: false; code: "BILLING_UNAVAILABLE" }> {
  const allowed = await guardAudited(userId, "plan.choose", { kind: "org", orgId }, environment);
  if (!allowed.ok) return allowed;
  const picked = await choosable(planCode, environment);
  if (!picked.ok) return picked;
  const notReady = await productionGate(db, "manage", environment);
  if (notReady) return notReady;
  const { plan } = picked;
  const amount = (period === "YEAR" ? plan.priceYearly! : plan.priceMonthly!).toFixed(2);

  let paid: Awaited<ReturnType<BillingProvider["checkout"]>>;
  try {
    paid = await billing.checkout({ orgId, planCode, period, amount, currency: plan.currency, vatPct: plan.vatPct.toFixed(2), stripePriceIds: plan.stripePriceIds });
  } catch {
    return { ok: false, code: "BILLING_UNAVAILABLE" };
  }
  // Stripe: the payer goes to the provider's page; the paid invoice arrives by webhook (B03).
  if (!paid.paid) return { ok: true, redirectUrl: paid.redirectUrl };
  const { providerRef } = paid;

  const now = new Date();
  const currentPeriodEnd = new Date(now);
  if (period === "YEAR") currentPeriodEnd.setUTCFullYear(now.getUTCFullYear() + 1);
  else currentPeriodEnd.setUTCMonth(now.getUTCMonth() + 1);
  const data = { planCode, period, status: "ACTIVE" as const, currentPeriodEnd, providerRef };
  await db.$transaction(async (tx) => {
    await tx.subscription.upsert({ where: { orgId }, create: { orgId, ...data }, update: data });
    await auditTx(tx, {
      actorId: allowed.actor.userId,
      action: "subscription.checkout",
      entityType: "Organization",
      entityId: orgId,
      environment,
      ...allowed.acting,
      metadata: { planCode, period, amount, currency: plan.currency, providerRef, currentPeriodEnd: currentPeriodEnd.toISOString() },
    });
  });
  return { ok: true };
}

// The billing provider's self-service page (Stripe customer portal) for the firm. Same right as choosing a plan.
export async function billingPortal(
  userId: string | null,
  orgId: string,
  environment: AppEnvironment,
  billing: BillingProvider = fakeBillingProvider,
): Promise<{ ok: true; url: string } | GuardFailure | { ok: false; code: "PORTAL_UNAVAILABLE" }> {
  const allowed = await guardAudited(userId, "plan.choose", { kind: "org", orgId }, environment);
  if (!allowed.ok) return allowed;
  if (!billing.portal) return { ok: false, code: "PORTAL_UNAVAILABLE" };
  try {
    return { ok: true, ...(await billing.portal({ orgId })) };
  } catch {
    return { ok: false, code: "PORTAL_UNAVAILABLE" };
  }
}
