import { Prisma, type AppEnvironment, type BillingPeriod } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx } from "@/lib/audit";
import type { BillingEvent } from "@/lib/providers/types";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});

// Applies a signed billing webhook event (B03). The ProviderEvent row and the state change commit
// together, so an event ID changes state at most once, even when delivered twice at the same time.
export async function applyBillingEvent(
  provider: string,
  event: BillingEvent,
  environment: AppEnvironment,
): Promise<{ ok: true; duplicate: boolean } | { ok: false; code: "ENVIRONMENT_MISMATCH" }> {
  // Test-mode events belong to the sandbox, live events to production (spec §3.2, T04).
  if (event.livemode !== (environment === "production")) return { ok: false, code: "ENVIRONMENT_MISMATCH" };
  return db.$transaction(async (tx) => {
    const inserted = await tx.$executeRaw`
      INSERT INTO "ProviderEvent" (provider, "eventId") VALUES (${provider}, ${event.id}) ON CONFLICT DO NOTHING`;
    if (inserted === 0) return { ok: true as const, duplicate: true };
    if (event.type === "invoice.paid") await invoicePaid(tx, event.id, obj(event.data.object), environment);
    if (event.type === "customer.subscription.deleted") await subscriptionDeleted(tx, String(event.data.object.id), environment);
    return { ok: true as const, duplicate: false };
  });
}

// A paid fee invoice (metadata feeChargeId, set by createInvoice) is one FeePayment. A paid
// subscription invoice (first period or renewal) makes the firm ACTIVE until the end of the billed
// period; firm, plan and period come from the metadata our checkout put on the subscription.
async function invoicePaid(tx: Prisma.TransactionClient, eventId: string, invoice: Obj, environment: AppEnvironment): Promise<void> {
  const feeChargeId = obj(invoice.metadata).feeChargeId;
  if (typeof feeChargeId === "string") {
    if (!(await tx.feeCharge.findUnique({ where: { id: feeChargeId }, select: { id: true } }))) return;
    const amount = new Prisma.Decimal(Number(invoice.amount_paid) || 0).div(100);
    await tx.feePayment.create({ data: { feeChargeId, amount, providerEventId: eventId } });
    await auditTx(tx, {
      action: "fee.paid",
      entityType: "FeeCharge",
      entityId: feeChargeId,
      environment,
      metadata: { invoice: String(invoice.id), amount: amount.toFixed(2), providerEventId: eventId },
    });
    return;
  }
  const details = obj(obj(invoice.parent).subscription_details);
  const meta = obj(details.metadata);
  const { orgId, planCode } = meta;
  const period: BillingPeriod | null = meta.period === "MONTH" || meta.period === "YEAR" ? meta.period : null;
  if (typeof orgId !== "string" || typeof planCode !== "string" || !period) return;
  if (!(await tx.organization.findUnique({ where: { id: orgId }, select: { id: true } }))) return;
  const lines = (obj(invoice.lines).data as Obj[] | undefined) ?? [];
  const end = Math.max(...lines.map((l) => Number(obj(l.period).end) || 0));
  if (!end) return;
  const data = { planCode, period, status: "ACTIVE" as const, currentPeriodEnd: new Date(end * 1000), providerRef: String(details.subscription) };
  await tx.subscription.upsert({ where: { orgId }, create: { orgId, ...data }, update: data });
  await auditTx(tx, {
    action: "subscription.paid",
    entityType: "Organization",
    entityId: orgId,
    environment,
    metadata: { planCode, period, invoice: String(invoice.id), providerRef: data.providerRef, currentPeriodEnd: data.currentPeriodEnd.toISOString() },
  });
}

// The subscription ended at Stripe (canceled in the portal, or unpaid to the end): the firm is on FREE.
async function subscriptionDeleted(tx: Prisma.TransactionClient, providerRef: string, environment: AppEnvironment): Promise<void> {
  const sub = await tx.subscription.findFirst({ where: { providerRef } });
  if (!sub) return;
  await tx.subscription.update({ where: { id: sub.id }, data: { status: "CANCELED" } });
  await auditTx(tx, { action: "subscription.canceled", entityType: "Organization", entityId: sub.orgId, environment, metadata: { providerRef } });
}
