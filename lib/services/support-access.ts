import type { AppEnvironment, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { withAudit } from "@/lib/audit";
import { sha256hex } from "@/lib/ids";
import { isSupport } from "@/lib/services/support";

// How long one break-glass opening lasts.
const SUPPORT_ACCESS_MINUTES = 60;

// Break-glass (spec §7, A08): support reads a case's files only through a SupportAccess row with a
// reason, until it expires, while the account is still a live SUPPORT or ADMIN with MFA (E03).
const live = (supportUserId: string): Prisma.SupportAccessWhereInput => ({
  supportUserId,
  expiresAt: { gt: new Date() },
  supportUser: { deletedAt: null, role: { in: ["SUPPORT", "ADMIN"] }, mfaEnabled: true },
});

export async function liveSupportCaseIds(supportUserId: string): Promise<string[]> {
  const rows = await db.supportAccess.findMany({ where: live(supportUserId), select: { caseId: true } });
  return rows.map((r) => r.caseId);
}

export function activeSupportAccess(supportUserId: string, caseId: string) {
  return db.supportAccess.findFirst({
    where: { ...live(supportUserId), caseId },
    orderBy: { expiresAt: "desc" },
    select: { id: true, reason: true, expiresAt: true },
  });
}

// Support opens break-glass on one case: a reason is required, the row expires after
// SUPPORT_ACCESS_MINUTES, and the opening is audited in the same transaction.
export async function openSupportAccess(
  supportUserId: string,
  caseId: string,
  reason: string,
  environment: AppEnvironment,
): Promise<{ ok: true; id: string; expiresAt: Date } | { ok: false; code: "FORBIDDEN" | "REASON_REQUIRED" | "NOT_FOUND" }> {
  if (!(await isSupport(supportUserId))) return { ok: false, code: "FORBIDDEN" };
  const why = reason.trim();
  if (!why) return { ok: false, code: "REASON_REQUIRED" };
  const kase = await db.case.findFirst({ where: { id: caseId, deletedAt: null }, select: { ownerOrgId: true } });
  if (!kase) return { ok: false, code: "NOT_FOUND" };
  const expiresAt = new Date(Date.now() + SUPPORT_ACCESS_MINUTES * 60_000);
  return withAudit(async (tx) => {
    const row = await tx.supportAccess.create({ data: { supportUserId, caseId, reason: why, expiresAt }, select: { id: true } });
    return {
      result: { ok: true as const, id: row.id, expiresAt },
      audit: {
        actorId: supportUserId,
        action: "support.access.opened",
        entityType: "SupportAccess",
        entityId: row.id,
        reason: why,
        metadata: { caseId, ownerOrgId: kase.ownerOrgId, expiresAt: expiresAt.toISOString() },
        environment,
      },
    };
  });
}

// /api/files for a case key: allowed only with a live SupportAccess for that case; each read is
// audited with the opening's reason before the bytes go out.
export async function supportFileRead(supportUserId: string, caseId: string, key: string, environment: AppEnvironment): Promise<boolean> {
  const access = await activeSupportAccess(supportUserId, caseId);
  if (!access) return false;
  await withAudit(async () => ({
    result: undefined,
    audit: {
      actorId: supportUserId,
      action: "support.file.read",
      entityType: "Case",
      entityId: caseId,
      reason: access.reason,
      metadata: { supportAccessId: access.id, keySha256: sha256hex(key) }, // legacy keys can hold a file name
      environment,
    },
  }));
  return true;
}
