import type { AppEnvironment, RepresentationStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx, withAudit } from "@/lib/audit";
import { guard, type GuardFailure } from "@/lib/services/guard";
import { isSupport } from "@/lib/services/support";

// Company representation (spec §5, A06): person X may act for firm Y. The acting person uploads
// evidence; support checks it by hand: PENDING → VERIFIED | REJECTED, VERIFIED → REVOKED.
// A rejected or revoked person submits new evidence, which starts a new PENDING check.

export type Evidence = { objectKey: string; sha256: string; mimeType: string };

export type SupportRefusal = { ok: false; code: "FORBIDDEN" | "REASON_REQUIRED" | "NOT_FOUND" | "NOT_PENDING" | "NOT_VERIFIED" };

export async function representationStatus(userId: string, orgId: string) {
  return db.representation.findUnique({
    where: { userId_orgId: { userId, orgId } },
    select: { id: true, status: true, reason: true, submittedAt: true, checkedAt: true },
  });
}

export async function submitRepresentation(
  userId: string | null,
  orgId: string,
  evidence: Evidence,
  environment: AppEnvironment,
): Promise<{ ok: true; id: string } | GuardFailure | { ok: false; code: "ALREADY_VERIFIED" }> {
  const allowed = await guard(userId, "representation.submit", { kind: "org", orgId });
  if (!allowed.ok) return allowed;
  const uid = allowed.actor.userId;
  // Out of VERIFIED there is only REVOKED by support; new evidence must not reset a verified row to PENDING.
  if ((await representationStatus(uid, orgId))?.status === "VERIFIED") return { ok: false, code: "ALREADY_VERIFIED" };
  return withAudit(async (tx) => {
    const fields = {
      status: "PENDING" as const,
      evidenceObjectKey: evidence.objectKey,
      evidenceSha256: evidence.sha256,
      evidenceMimeType: evidence.mimeType,
      submittedAt: new Date(),
      checkedById: null,
      checkedAt: null,
      revokedAt: null,
      reason: null,
    };
    const row = await tx.representation.upsert({
      where: { userId_orgId: { userId: uid, orgId } },
      create: { userId: uid, orgId, ...fields },
      update: fields,
      select: { id: true },
    });
    return {
      result: { ok: true as const, id: row.id },
      audit: { actorId: uid, action: "representation.submitted", entityType: "Representation", entityId: row.id, environment, ...allowed.acting, representationId: row.id },
    };
  });
}

// A support decision: moves the row only from `from`, with a reason, in one transaction with its audit row.
async function supportTransition(
  supportUserId: string,
  id: string,
  from: RepresentationStatus,
  to: RepresentationStatus,
  reason: string,
  environment: AppEnvironment,
): Promise<{ ok: true } | SupportRefusal> {
  if (!(await isSupport(supportUserId))) return { ok: false, code: "FORBIDDEN" };
  const why = reason.trim();
  if (!why) return { ok: false, code: "REASON_REQUIRED" };
  return db.$transaction(async (tx) => {
    const row = await tx.representation.findUnique({ where: { id }, select: { orgId: true } });
    if (!row) return { ok: false as const, code: "NOT_FOUND" as const };
    const now = new Date();
    const moved = await tx.representation.updateMany({
      where: { id, status: from },
      data: to === "REVOKED" ? { status: to, revokedAt: now, reason: why } : { status: to, checkedById: supportUserId, checkedAt: now, reason: why },
    });
    if (moved.count === 0) return { ok: false as const, code: from === "PENDING" ? ("NOT_PENDING" as const) : ("NOT_VERIFIED" as const) };
    await auditTx(tx, {
      actorId: supportUserId,
      actorRole: "SUPPORT",
      action: `representation.${to.toLowerCase()}`,
      entityType: "Representation",
      entityId: id,
      representationId: id,
      actingForOrgId: row.orgId,
      reason: why,
      environment,
    });
    return { ok: true as const };
  });
}

export function verifyRepresentation(
  supportUserId: string,
  id: string,
  outcome: "VERIFIED" | "REJECTED",
  reason: string,
  environment: AppEnvironment,
) {
  return supportTransition(supportUserId, id, "PENDING", outcome, reason, environment);
}

// Takes effect on the person's next guarded call: guard() reads representations on every request (T06).
export function revokeRepresentation(supportUserId: string, id: string, reason: string, environment: AppEnvironment) {
  return supportTransition(supportUserId, id, "VERIFIED", "REVOKED", reason, environment);
}

// The support screen /admin/zastoupeni: checks waiting, and verified representations that can be revoked.
export async function representationQueue() {
  return db.representation.findMany({
    where: { status: { in: ["PENDING", "VERIFIED"] } },
    orderBy: { submittedAt: "asc" },
    select: {
      id: true,
      status: true,
      submittedAt: true,
      checkedAt: true,
      evidenceObjectKey: true,
      user: { select: { id: true, email: true } },
      org: { select: { legalName: true, registryId: true, countryCode: true } },
    },
  });
}

export async function representationEvidence(id: string): Promise<{ objectKey: string } | null> {
  const row = await db.representation.findUnique({ where: { id }, select: { evidenceObjectKey: true } });
  return row?.evidenceObjectKey ? { objectKey: row.evidenceObjectKey } : null;
}
