import { randomUUID } from "node:crypto";
import type { AppEnvironment } from "@prisma/client";
import { db } from "@/lib/db";
import { withAudit } from "@/lib/audit";
import { sha256hex } from "@/lib/ids";
import { guard, type GuardFailure } from "@/lib/services/guard";
import { isSupport } from "@/lib/services/support";
import { issueDocumentLink } from "@/lib/services/document-links";
import { flattenPdf } from "@/lib/providers/flattener";
import { storage } from "@/lib/providers/storage";

// Redacted copies for sharing (spec §8, A14). The owner uploads a redacted PDF of an original
// (an OWNER_ONLY version of the case); the server keeps only its flattened page images under an opaque
// key. The copy starts as SHARED_REDACTED with reviewedAt = null and becomes shareable (grant,
// channel attachment: lib/domain/visibility.ts SHAREABLE_REDACTED) only once support approves it.
// A rejected copy is superseded and never shareable. Originals are never shareable before U3.

const MAX_BYTES = 10 * 1024 * 1024;
const ALREADY_DECIDED = new Error("ALREADY_DECIDED");

export async function uploadRedactedVersion(
  userId: string | null,
  caseId: string,
  input: { sourceVersionId: string; file: { type: string; bytes: Buffer } },
  environment: AppEnvironment,
): Promise<{ ok: true; id: string } | GuardFailure | { ok: false; code: "BAD_FILE" }> {
  const allowed = await guard(userId, "document.upload", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const source = await db.documentVersion.findFirst({ where: { id: input.sourceVersionId, caseId, visibility: "OWNER_ONLY" }, select: { docType: true } });
  if (!source) return { ok: false, code: "NOT_FOUND" };
  if (input.file.type !== "application/pdf" || input.file.bytes.length === 0 || input.file.bytes.length > MAX_BYTES) return { ok: false, code: "BAD_FILE" };

  let flat: Buffer;
  try {
    flat = await flattenPdf(input.file.bytes);
  } catch {
    return { ok: false, code: "BAD_FILE" };
  }
  const { actor, acting } = allowed;
  const docType = `${source.docType}-redacted`;
  const objectKey = `case/${caseId}/versions/${randomUUID()}.pdf`;
  await storage.put(objectKey, flat, "application/pdf");
  return withAudit(async (tx) => {
    const last = await tx.documentVersion.findFirst({ where: { caseId, docType }, orderBy: { version: "desc" }, select: { version: true } });
    const row = await tx.documentVersion.create({
      data: {
        caseId,
        docType,
        version: (last?.version ?? 0) + 1,
        authorUserId: actor.userId,
        authorRole: actor.memberships.find((m) => m.orgId === acting.actingForOrgId)!.role,
        purpose: "SHARE_REDACTED",
        visibility: "SHARED_REDACTED",
        origin: "REDACTED_FLATTENED",
        inputsSnapshot: { sourceVersionId: input.sourceVersionId },
        objectKey,
        sha256: sha256hex(flat),
      },
      select: { id: true },
    });
    await issueDocumentLink(tx, row.id);
    return {
      result: { ok: true as const, id: row.id },
      audit: { actorId: actor.userId, action: "document.redacted", entityType: "DocumentVersion", entityId: row.id, environment, ...acting, metadata: { caseId, sourceVersionId: input.sourceVersionId } },
    };
  });
}

const pendingWhere = { origin: "REDACTED_FLATTENED", reviewedAt: null, supersededAt: null } as const;

// Support's queue: flattened copies not yet decided, oldest first.
export async function redactionQueue(userId: string) {
  if (!(await isSupport(userId))) return { ok: false as const, code: "FORBIDDEN" as const };
  const versions = await db.documentVersion.findMany({
    where: pendingWhere,
    select: { id: true, caseId: true, docType: true, version: true, inputsSnapshot: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });
  return { ok: true as const, versions };
}

// APPROVED sets reviewedBy/At (shareable from now on); REJECTED supersedes the copy. Final.
export async function reviewRedaction(
  userId: string,
  versionId: string,
  decision: "APPROVED" | "REJECTED",
  environment: AppEnvironment,
): Promise<{ ok: true } | { ok: false; code: "FORBIDDEN" | "NOT_FOUND" | "ALREADY_DECIDED" }> {
  if (!(await isSupport(userId))) return { ok: false, code: "FORBIDDEN" };
  const v = await db.documentVersion.findFirst({ where: { id: versionId, origin: "REDACTED_FLATTENED" }, select: { id: true } });
  if (!v) return { ok: false, code: "NOT_FOUND" };
  const now = new Date();
  try {
    await withAudit(async (tx) => {
      const { count } = await tx.documentVersion.updateMany({
        where: { id: versionId, ...pendingWhere },
        data: decision === "APPROVED" ? { reviewedById: userId, reviewedAt: now } : { reviewedById: userId, supersededAt: now },
      });
      if (count !== 1) throw ALREADY_DECIDED; // decided before or concurrently; roll back this audit row
      return { result: undefined, audit: { actorId: userId, actorRole: "SUPPORT", action: `document.redaction.${decision}`, entityType: "DocumentVersion", entityId: versionId, environment } };
    });
  } catch (e) {
    if (e === ALREADY_DECIDED) return { ok: false, code: "ALREADY_DECIDED" };
    throw e;
  }
  return { ok: true };
}

// The file of a pending copy, for support's decision only. Audited; anyone else or a decided copy: null.
export async function redactionFile(userId: string, versionId: string, environment: AppEnvironment) {
  if (!(await isSupport(userId))) return null;
  const v = await db.documentVersion.findFirst({ where: { id: versionId, ...pendingWhere }, select: { id: true, objectKey: true } });
  if (!v) return null;
  await withAudit(async () => ({
    result: undefined,
    audit: { actorId: userId, actorRole: "SUPPORT", action: "document.redaction.open", entityType: "DocumentVersion", entityId: v.id, environment },
  }));
  return { documentVersionId: v.id, objectKey: v.objectKey };
}
