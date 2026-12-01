import type { AppEnvironment, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx } from "@/lib/audit";
import { guard, type Acting, type GuardFailure } from "@/lib/services/guard";
import { isSupport } from "@/lib/services/support";

// The case's commitments (C05, spec §6 "commitment"). An agency holding an unrevoked AGENCY_MANDATE is
// one: while it holds it, a SELL deal on the case can be negotiated but never finally confirmed.
// Settling the mandate: a termination both sides confirm in the agency channel, or a support decision
// with a reason. It revokes the agency's right (its collection actions and reads end with it), clears
// the case's collection status and Case.activeDealId, so a new SELL approval can run.

type Tx = Prisma.TransactionClient;
type Right = { id: string; caseId: string; orgId: string; sourceDealId: string | null };

export const ACTIVE_COMMITMENT = { ok: false, code: "ACTIVE_COMMITMENT" } as const;
const NOT_FOUND = { ok: false, code: "NOT_FOUND" } as const;
const NO_MANDATE = { ok: false, code: "NO_MANDATE" } as const;
const REASON_REQUIRED = { ok: false, code: "REASON_REQUIRED" } as const;
const PENDING = { ok: true, status: "PENDING" } as const;
const SETTLED = { ok: true, status: "SETTLED" } as const;

export async function mandateHeld(tx: Tx, caseId: string): Promise<boolean> {
  return (await tx.caseRight.count({ where: { caseId, kind: "AGENCY_MANDATE", revokedAt: null } })) > 0;
}

const findRight = (id: string) =>
  db.caseRight.findFirst({ where: { id, kind: "AGENCY_MANDATE", case: { deletedAt: null } }, select: { id: true, caseId: true, orgId: true, sourceDealId: true } });

// Under the case lock (the A16 order starts with the case): the termination row, or null when the
// right was revoked some other way (a cancelled deal) without a settled termination.
async function openTermination(tx: Tx, right: Right) {
  await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${right.caseId} FOR UPDATE`;
  const t = await tx.mandateTermination.upsert({ where: { caseRightId: right.id }, create: { caseRightId: right.id }, update: {} });
  if (t.settledAt) return t;
  const { revokedAt } = await tx.caseRight.findUniqueOrThrow({ where: { id: right.id }, select: { revokedAt: true } });
  return revokedAt ? null : t;
}

async function settle(
  tx: Tx,
  right: Right,
  terminationId: string,
  decision: { decidedById?: string; reason?: string },
  audit: { actorId: string; environment: AppEnvironment } & Partial<Acting>,
) {
  const now = new Date();
  await tx.mandateTermination.update({ where: { id: terminationId }, data: { ...decision, settledAt: now } });
  await tx.caseRight.update({ where: { id: right.id }, data: { revokedAt: now } });
  await tx.case.update({ where: { id: right.caseId }, data: { collectionStatus: null } });
  if (right.sourceDealId) await tx.case.updateMany({ where: { id: right.caseId, activeDealId: right.sourceDealId }, data: { activeDealId: null } });
  await auditTx(tx, {
    ...audit,
    action: "mandate.terminated",
    entityType: "CaseRight",
    entityId: right.id,
    reason: decision.reason,
    metadata: { caseId: right.caseId, orgId: right.orgId, sourceDealId: right.sourceDealId, terminationId, by: decision.decidedById ? "SUPPORT" : "PARTIES" },
  });
}

// The owner or the agency confirms the termination in the agency channel (the deal's channel). The
// second side's confirmation settles it. Replays change nothing. A legacy mandate has no channel:
// only support can settle it.
export async function agreeMandateTermination(
  userId: string | null,
  orgId: string,
  caseRightId: string,
  environment: AppEnvironment,
): Promise<GuardFailure | typeof NO_MANDATE | typeof PENDING | typeof SETTLED> {
  if (!userId) return { ok: false, code: "UNAUTHENTICATED" };
  const right = await findRight(caseRightId);
  if (!right?.sourceDealId) return NOT_FOUND;
  const deal = await db.deal.findUniqueOrThrow({ where: { id: right.sourceDealId }, select: { offerId: true, counterpartyOrgId: true } });
  const channel = await db.channel.findUniqueOrThrow({ where: { offerId_counterpartyOrgId: deal }, select: { id: true } });
  const allowed = await guard(userId, "deal.propose", { kind: "channel", channelId: channel.id, orgId });
  if (!allowed.ok) return allowed;
  const side = orgId === deal.counterpartyOrgId ? "agency" : "owner";

  return db.$transaction(async (tx) => {
    const t = await openTermination(tx, right);
    if (!t) return NO_MANDATE;
    if (t.settledAt) return SETTLED;
    const at = new Date();
    const mine = side === "agency" ? !t.agencyConfirmedAt && { agencyConfirmedById: userId, agencyConfirmedAt: at } : !t.ownerConfirmedAt && { ownerConfirmedById: userId, ownerConfirmedAt: at };
    if (!mine) return PENDING;
    const row = await tx.mandateTermination.update({ where: { id: t.id }, data: mine });
    const audit = { actorId: userId, environment, ...allowed.acting };
    await auditTx(tx, { ...audit, action: "mandate.termination_confirm", entityType: "CaseRight", entityId: right.id, metadata: { caseId: right.caseId, side, terminationId: t.id } });
    if (!row.agencyConfirmedAt || !row.ownerConfirmedAt) return PENDING;
    await settle(tx, right, t.id, {}, audit);
    return SETTLED;
  });
}

// Support settles a mandate with a reason (a dispute between the parties, a legacy mandate).
export async function decideMandateTermination(
  userId: string | null,
  caseRightId: string,
  reason: string,
  environment: AppEnvironment,
): Promise<GuardFailure | typeof REASON_REQUIRED | typeof NO_MANDATE | typeof SETTLED> {
  if (!userId) return { ok: false, code: "UNAUTHENTICATED" };
  if (!(await isSupport(userId))) return { ok: false, code: "FORBIDDEN" };
  if (!reason.trim()) return REASON_REQUIRED;
  const right = await findRight(caseRightId);
  if (!right) return NOT_FOUND;

  return db.$transaction(async (tx) => {
    const t = await openTermination(tx, right);
    if (!t) return NO_MANDATE;
    if (t.settledAt) return SETTLED;
    await settle(tx, right, t.id, { decidedById: userId, reason: reason.trim() }, { actorId: userId, environment });
    return SETTLED;
  });
}
