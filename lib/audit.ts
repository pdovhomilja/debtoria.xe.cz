import type { AppEnvironment, Prisma } from "@prisma/client";
import { db } from "@/lib/db";

// v1 audit row. Metadata holds IDs and hashes only, never document content or debtor PII.
export type AuditEntry = {
  actorId?: string;
  actorRole?: string;
  action: string;
  entityType: string;
  entityId?: string;
  metadata?: Prisma.InputJsonValue;
  actingForOrgId?: string;
  identityVerificationId?: string;
  representationId?: string;
  dealVersionId?: string;
  reason?: string;
  environment: AppEnvironment;
};

// Writes the audit row inside the caller's transaction: if it fails, the action rolls back.
export async function auditTx(tx: Prisma.TransactionClient, entry: AuditEntry): Promise<void> {
  await tx.auditLog.create({ data: entry });
}

// Runs an action and its audit row in one transaction.
export function withAudit<T>(
  fn: (tx: Prisma.TransactionClient) => Promise<{ result: T; audit: AuditEntry }>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    const { result, audit } = await fn(tx);
    await auditTx(tx, audit);
    return result;
  });
}

/**
 * @deprecated Writes outside the action's transaction and swallows errors.
 * New code uses `withAudit` / `auditTx`.
 */
export async function audit(a: {
  actorId?: string;
  actorRole?: string;
  action: string;
  entityType: string;
  entityId?: string;
  metadata?: unknown;
}): Promise<void> {
  try {
    await db.auditLog.create({
      data: {
        actorId: a.actorId,
        actorRole: a.actorRole,
        action: a.action,
        entityType: a.entityType,
        entityId: a.entityId,
        metadata: a.metadata === undefined ? undefined : (a.metadata as object),
      },
    });
  } catch (err) {
    console.error("audit() failed:", err);
  }
}
