import { Prisma, type AppEnvironment, type CancellationStatus, type DealStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx } from "@/lib/audit";
import { ConfigMissing, ConfigNotApproved, getConfig } from "@/lib/config";
import { assertDealTransition } from "@/lib/domain/deal-machine";
import { guard, type GuardFailure } from "@/lib/services/guard";
import { isSupport } from "@/lib/services/support";

// Cancellation after agreement (A19, spec §6, Config.d7). Either side's owner files a request with a
// reason; support decides with a reason. Approved: the deal → CANCELLED, the pair's U1 grants and any
// right sourced from the deal are revoked, Case.activeDealId is cleared and, where the decision sets a
// payer's fee to a different amount, one FeeCorrection (decided − charged) is appended. Nothing is
// deleted or updated in the ledgers: the deal, its approvals and the original FeeCharge stay.
// The decision is idempotent by its key: a replay returns the stored result and writes nothing.

const NOT_FOUND = { ok: false, code: "NOT_FOUND" } as const;
const REASON_REQUIRED = { ok: false, code: "REASON_REQUIRED" } as const;
const NOT_CANCELLABLE = { ok: false, code: "DEAL_NOT_CANCELLABLE" } as const;
const REQUEST_PENDING = { ok: false, code: "REQUEST_PENDING" } as const;
const ALREADY_DECIDED = { ok: false, code: "ALREADY_DECIDED" } as const;
const INVALID_AMOUNT = { ok: false, code: "INVALID_AMOUNT" } as const;
const CONFIG_NOT_APPROVED = { ok: false, code: "CONFIG_NOT_APPROVED" } as const;

const CANCELLABLE: DealStatus[] = ["AGREED", "HANDING_OVER"];
const AMOUNT = /^\d+(\.\d{1,2})?$/;

type Tx = Prisma.TransactionClient;

async function lock(tx: Tx, caseId: string, dealId: string) {
  // The A16 order: the case first, then the deal.
  await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${caseId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "Deal" WHERE id = ${dealId} FOR UPDATE`;
}

// The owner of either side asks support to cancel an agreed deal. One open request per deal.
export async function requestCancellation(
  userId: string | null,
  orgId: string,
  dealId: string,
  reason: string,
  environment: AppEnvironment,
): Promise<GuardFailure | typeof REASON_REQUIRED | typeof NOT_CANCELLABLE | typeof REQUEST_PENDING | { ok: true; requestId: string }> {
  if (!userId) return { ok: false, code: "UNAUTHENTICATED" };
  const deal = await db.deal.findFirst({
    where: { id: dealId, offer: { case: { deletedAt: null } } },
    select: { id: true, offerId: true, counterpartyOrgId: true, offer: { select: { caseId: true } } },
  });
  if (!deal) return NOT_FOUND;
  const channel = await db.channel.findUniqueOrThrow({ where: { offerId_counterpartyOrgId: { offerId: deal.offerId, counterpartyOrgId: deal.counterpartyOrgId } }, select: { id: true } });
  const allowed = await guard(userId, "deal.propose", { kind: "channel", channelId: channel.id, orgId });
  if (!allowed.ok) return allowed;
  if (!reason.trim()) return REASON_REQUIRED;

  return db.$transaction(async (tx) => {
    await lock(tx, deal.offer.caseId, deal.id);
    const { status, agreedVersionId } = await tx.deal.findUniqueOrThrow({ where: { id: deal.id }, select: { status: true, agreedVersionId: true } });
    if (!CANCELLABLE.includes(status)) return NOT_CANCELLABLE;
    if (await tx.cancellationRequest.count({ where: { dealId: deal.id, status: "PENDING" } })) return REQUEST_PENDING;
    const req = await tx.cancellationRequest.create({ data: { dealId: deal.id, requestedById: userId, requestedByOrgId: orgId, reason: reason.trim() } });
    await auditTx(tx, {
      actorId: userId,
      action: "deal.cancel_request",
      entityType: "Deal",
      entityId: deal.id,
      dealVersionId: agreedVersionId ?? undefined,
      reason: req.reason,
      metadata: { requestId: req.id },
      environment,
      ...allowed.acting,
    });
    return { ok: true as const, requestId: req.id };
  });
}

export type Decision = {
  decision: "CANCEL" | "REJECT";
  reason: string;
  // The fee each FeeCharge's payer still owes after the cancellation; a charge not listed keeps its amount.
  feeAmounts?: Record<string, string>;
};

type Decided = { ok: true; status: CancellationStatus; feeCorrectionIds: string[] };

// Read on the decision's own transaction: a replay waiting on the lock holds a pool connection already.
async function stored(tx: Tx, requestId: string, idempotencyKey: string): Promise<Decided> {
  const req = await tx.cancellationRequest.findUniqueOrThrow({ where: { id: requestId }, select: { status: true } });
  const rows = await tx.feeCorrection.findMany({ where: { idempotencyKey: { startsWith: `${idempotencyKey}:` } }, select: { id: true }, orderBy: { id: "asc" } });
  return { ok: true, status: req.status, feeCorrectionIds: rows.map((r) => r.id) };
}

// Support decides a pending request (Config.d7 SUPPORT_WITH_REASON). Audited with who, why and when.
export async function decideCancellation(
  userId: string | null,
  requestId: string,
  input: Decision,
  idempotencyKey: string,
  environment: AppEnvironment,
): Promise<
  GuardFailure | typeof REASON_REQUIRED | typeof NOT_CANCELLABLE | typeof ALREADY_DECIDED | typeof INVALID_AMOUNT | typeof CONFIG_NOT_APPROVED | Decided
> {
  if (!userId) return { ok: false, code: "UNAUTHENTICATED" };
  if (!(await isSupport(userId))) return { ok: false, code: "FORBIDDEN" };
  const reason = input.reason.trim();
  if (!reason) return REASON_REQUIRED;
  try {
    await getConfig("d7", environment);
  } catch (e) {
    if (e instanceof ConfigMissing || e instanceof ConfigNotApproved) return CONFIG_NOT_APPROVED;
    throw e;
  }
  const req = await db.cancellationRequest.findUnique({ where: { id: requestId }, select: { id: true, dealId: true, deal: { select: { offer: { select: { caseId: true } } } } } });
  if (!req) return NOT_FOUND;
  const amounts = input.decision === "CANCEL" ? (input.feeAmounts ?? {}) : {};
  if (Object.values(amounts).some((a) => !AMOUNT.test(a))) return INVALID_AMOUNT;

  return db.$transaction(async (tx) => {
    await lock(tx, req.deal.offer.caseId, req.dealId);
    const current = await tx.cancellationRequest.findUniqueOrThrow({ where: { id: req.id }, select: { status: true, idempotencyKey: true } });
    if (current.status !== "PENDING") return current.idempotencyKey === idempotencyKey ? stored(tx, req.id, idempotencyKey) : ALREADY_DECIDED;
    const deal = await tx.deal.findUniqueOrThrow({ where: { id: req.dealId }, select: { status: true, offerId: true, counterpartyOrgId: true, agreedVersionId: true } });
    const decided = { decidedById: userId, decisionReason: reason, decidedAt: new Date(), idempotencyKey };
    const audit = { actorId: userId, entityType: "Deal", entityId: req.dealId, dealVersionId: deal.agreedVersionId ?? undefined, reason, environment };

    if (input.decision === "REJECT") {
      await tx.cancellationRequest.update({ where: { id: req.id }, data: { ...decided, status: "REJECTED" } });
      await auditTx(tx, { ...audit, action: "deal.cancel_rejected", metadata: { requestId: req.id, idempotencyKey } });
      return { ok: true as const, status: "REJECTED" as const, feeCorrectionIds: [] };
    }

    if (!CANCELLABLE.includes(deal.status)) return NOT_CANCELLABLE;
    const charges = await tx.feeCharge.findMany({ where: { dealId: req.dealId }, select: { id: true, amount: true }, orderBy: { id: "asc" } });
    if (Object.keys(amounts).some((id) => !charges.some((c) => c.id === id))) return INVALID_AMOUNT;
    if (charges.some((c) => amounts[c.id] !== undefined && new Prisma.Decimal(amounts[c.id]).gt(c.amount))) return INVALID_AMOUNT;

    assertDealTransition(deal.status, "CANCELLED");
    await tx.deal.update({ where: { id: req.dealId }, data: { status: "CANCELLED" } });
    const now = new Date();
    const grants = await tx.accessGrant.findMany({ where: { offerId: deal.offerId, granteeOrgId: deal.counterpartyOrgId, revokedAt: null }, select: { id: true } });
    await tx.accessGrant.updateMany({ where: { id: { in: grants.map((g) => g.id) } }, data: { revokedAt: now, revokedReason: "deal.cancelled" } });
    const rights = await tx.caseRight.findMany({ where: { sourceDealId: req.dealId, revokedAt: null }, select: { id: true } });
    await tx.caseRight.updateMany({ where: { id: { in: rights.map((r) => r.id) } }, data: { revokedAt: now } });
    await tx.case.updateMany({ where: { id: req.deal.offer.caseId, activeDealId: req.dealId }, data: { activeDealId: null } });

    const feeCorrectionIds: string[] = [];
    for (const c of charges) {
      if (amounts[c.id] === undefined) continue;
      const delta = new Prisma.Decimal(amounts[c.id]).minus(c.amount);
      if (delta.isZero()) continue;
      const row = await tx.feeCorrection.create({ data: { feeChargeId: c.id, amount: delta, reason, byUserId: userId, idempotencyKey: `${idempotencyKey}:${c.id}` }, select: { id: true } });
      feeCorrectionIds.push(row.id);
    }
    feeCorrectionIds.sort();

    await tx.cancellationRequest.update({ where: { id: req.id }, data: { ...decided, status: "APPROVED" } });
    await auditTx(tx, {
      ...audit,
      action: "deal.cancelled",
      metadata: { requestId: req.id, idempotencyKey, feeCorrectionIds, revokedGrantIds: grants.map((g) => g.id), revokedRightIds: rights.map((r) => r.id) },
    });
    return { ok: true as const, status: "APPROVED" as const, feeCorrectionIds };
  });
}

// /admin/storna: the open requests with what support needs to decide (the deal, who asks and why, the fees).
export async function cancellationQueue() {
  const rows = await db.cancellationRequest.findMany({
    where: { status: "PENDING" },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      reason: true,
      createdAt: true,
      requestedById: true,
      requestedByOrgId: true,
      deal: { select: { id: true, status: true, offer: { select: { type: true, case: { select: { reference: true } } } } } },
    },
  });
  return Promise.all(
    rows.map(async (r) => ({
      ...r,
      requestedBy: await db.user.findUnique({ where: { id: r.requestedById }, select: { email: true } }),
      requestedByOrg: await db.organization.findUnique({ where: { id: r.requestedByOrgId }, select: { legalName: true } }),
      charges: await db.feeCharge.findMany({
        where: { dealId: r.deal.id },
        orderBy: { id: "asc" },
        select: { id: true, amount: true, currency: true, payerOrg: { select: { legalName: true } } },
      }),
    })),
  );
}
