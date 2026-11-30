import { randomUUID } from "node:crypto";
import type { AppEnvironment, LegalOrderScope, LegalOrderStatus, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx } from "@/lib/audit";
import { guard, guardAudited, type GuardFailure } from "@/lib/services/guard";
import { isSupport } from "@/lib/services/support";
import { issueDocumentLink } from "@/lib/services/document-links";
import { storage } from "@/lib/providers/storage";
import { sha256hex } from "@/lib/ids";
import { ISSUED_DOC_TYPES } from "@/lib/domain/presuit";

// Attorney module (B14, spec §4 LegalOrder). The client orders a verified attorney directly and picks
// exactly which document versions to share; the attorney reads only those, through the order's
// ATTORNEY CaseRight (lib/services/guard.ts). The attorney bills the client outside the platform:
// nothing here writes a FeeCharge or any fee or commission.

type Refusal<C extends string> = { ok: false; code: C };
const OPEN: LegalOrderStatus[] = ["REQUESTED", "ACCEPTED", "NEEDS_INFO"];

// Verified attorneys for the client's picker.
export async function verifiedAttorneys(): Promise<{ userId: string; firmName: string; cakNumber: string }[]> {
  return db.attorneyProfile.findMany({
    where: { status: "VERIFIED", user: { role: "ATTORNEY", deletedAt: null } },
    select: { userId: true, firmName: true, cakNumber: true },
    orderBy: { firmName: "asc" },
  });
}

// The attorney's own firm (created at signup), which holds the order's CaseRight.
async function attorneyFirm(client: Prisma.TransactionClient, userId: string): Promise<string | null> {
  const verified = await client.attorneyProfile.count({ where: { userId, status: "VERIFIED", user: { role: "ATTORNEY", deletedAt: null } } });
  if (!verified) return null;
  const m = await client.membership.findFirst({ where: { userId, role: "OWNER" }, select: { organizationId: true } });
  return m?.organizationId ?? null;
}

// The client's explicit order: the acting person of the owner's firm (binding, like any order).
export async function orderLegalReview(
  userId: string | null,
  caseId: string,
  input: { attorneyUserId: string; scope: LegalOrderScope; docVersionIds: string[] },
  environment: AppEnvironment,
): Promise<
  | { ok: true; orderId: string }
  | GuardFailure
  | Refusal<"ATTORNEY_NOT_VERIFIED" | "NO_DOCUMENTS" | "DOCUMENT_NOT_IN_CASE" | "ORDER_OPEN">
> {
  const allowed = await guardAudited(userId, "legal.order", { kind: "case", caseId }, environment);
  if (!allowed.ok) return allowed;
  const docIds = [...new Set(input.docVersionIds)];
  if (!docIds.length) return { ok: false, code: "NO_DOCUMENTS" };

  return db.$transaction(async (tx) => {
    // Case lock first (repo lock order): two clicks cannot open the same review twice.
    await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${caseId} FOR UPDATE`;
    const firmId = await attorneyFirm(tx, input.attorneyUserId);
    if (!firmId) return { ok: false as const, code: "ATTORNEY_NOT_VERIFIED" as const };
    if ((await tx.documentVersion.count({ where: { id: { in: docIds }, caseId } })) !== docIds.length) {
      return { ok: false as const, code: "DOCUMENT_NOT_IN_CASE" as const };
    }
    const open = await tx.legalOrder.count({ where: { caseId, attorneyUserId: input.attorneyUserId, scope: input.scope, status: { in: OPEN } } });
    if (open) return { ok: false as const, code: "ORDER_OPEN" as const };

    const { ownerOrgId } = await tx.case.findUniqueOrThrow({ where: { id: caseId }, select: { ownerOrgId: true } });
    const order = await tx.legalOrder.create({
      data: { caseId, clientOrgId: ownerOrgId, attorneyUserId: input.attorneyUserId, scope: input.scope, sharedDocVersionIds: docIds, createdById: allowed.actor.userId },
    });
    await tx.caseRight.create({ data: { caseId, orgId: firmId, kind: "ATTORNEY", sourceLegalOrderId: order.id } });
    await auditTx(tx, {
      actorId: allowed.actor.userId,
      action: "legalOrder.created",
      entityType: "LegalOrder",
      entityId: order.id,
      metadata: { caseId, attorneyUserId: input.attorneyUserId, scope: input.scope, sharedDocVersionIds: docIds },
      environment,
      ...allowed.acting,
    });
    return { ok: true as const, orderId: order.id };
  });
}

export type AttorneyResponse =
  | { decision: "ACCEPT"; conflictFree: boolean; priceNote?: string }
  | { decision: "DECLINE" }
  | { decision: "NEEDS_INFO"; question: string };

// The attorney's answer (spec §6): REQUESTED → ACCEPTED | DECLINED; ACCEPTED → NEEDS_INFO.
// A decline closes the order and revokes its right in the same transaction.
export async function respondToOrder(
  userId: string | null,
  orderId: string,
  response: AttorneyResponse,
  environment: AppEnvironment,
): Promise<{ ok: true; status: LegalOrderStatus } | Refusal<"NOT_FOUND" | "CONFLICT_NOT_DECLARED"> | { ok: false; code: "WRONG_STATUS"; status: LegalOrderStatus }> {
  if (!userId) return { ok: false, code: "NOT_FOUND" };
  if (response.decision === "ACCEPT" && !response.conflictFree) return { ok: false, code: "CONFLICT_NOT_DECLARED" };
  return db.$transaction(async (tx) => {
    const [row] = await tx.$queryRaw<{ status: LegalOrderStatus; attorneyUserId: string }[]>`
      SELECT status, "attorneyUserId" FROM "LegalOrder" WHERE id = ${orderId} FOR UPDATE`;
    if (!row || row.attorneyUserId !== userId || !(await attorneyFirm(tx, userId))) return { ok: false as const, code: "NOT_FOUND" as const };
    const from: LegalOrderStatus = response.decision === "NEEDS_INFO" ? "ACCEPTED" : "REQUESTED";
    if (row.status !== from) return { ok: false as const, code: "WRONG_STATUS" as const, status: row.status };

    const now = new Date();
    const data: Prisma.LegalOrderUpdateInput =
      response.decision === "ACCEPT"
        ? { status: "ACCEPTED", conflictDeclaredAt: now, attorneyPriceNote: response.priceNote?.trim() || null }
        : response.decision === "DECLINE"
          ? { status: "DECLINED" }
          : { status: "NEEDS_INFO", infoRequest: response.question.trim() };
    const order = await tx.legalOrder.update({ where: { id: orderId }, data, select: { status: true, caseId: true } });
    if (response.decision === "DECLINE") {
      await tx.caseRight.updateMany({ where: { sourceLegalOrderId: orderId, kind: "ATTORNEY", revokedAt: null }, data: { revokedAt: now } });
    }
    await auditTx(tx, {
      actorId: userId,
      action: { ACCEPT: "legalOrder.accepted", DECLINE: "legalOrder.declined", NEEDS_INFO: "legalOrder.infoRequested" }[response.decision],
      entityType: "LegalOrder",
      entityId: orderId,
      metadata: { caseId: order.caseId },
      environment,
    });
    return { ok: true as const, status: order.status };
  });
}

// The client answers the attorney's question, may share more versions of the case: NEEDS_INFO → ACCEPTED.
export async function answerInfoRequest(
  userId: string | null,
  orderId: string,
  input: { reply: string; addDocVersionIds: string[] },
  environment: AppEnvironment,
): Promise<{ ok: true; status: LegalOrderStatus } | GuardFailure | Refusal<"DOCUMENT_NOT_IN_CASE"> | { ok: false; code: "WRONG_STATUS"; status: LegalOrderStatus }> {
  const found = await db.legalOrder.findUnique({ where: { id: orderId }, select: { caseId: true } });
  if (!found) return { ok: false, code: "NOT_FOUND" };
  const allowed = await guardAudited(userId, "legal.order", { kind: "case", caseId: found.caseId }, environment);
  if (!allowed.ok) return allowed;
  const add = [...new Set(input.addDocVersionIds)];

  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${found.caseId} FOR UPDATE`;
    const order = await tx.legalOrder.findUniqueOrThrow({ where: { id: orderId }, select: { status: true, sharedDocVersionIds: true } });
    if (order.status !== "NEEDS_INFO") return { ok: false as const, code: "WRONG_STATUS" as const, status: order.status };
    if ((await tx.documentVersion.count({ where: { id: { in: add }, caseId: found.caseId } })) !== add.length) {
      return { ok: false as const, code: "DOCUMENT_NOT_IN_CASE" as const };
    }
    const shared = [...order.sharedDocVersionIds, ...add.filter((id) => !order.sharedDocVersionIds.includes(id))];
    const updated = await tx.legalOrder.update({ where: { id: orderId }, data: { status: "ACCEPTED", infoReply: input.reply.trim(), sharedDocVersionIds: shared }, select: { status: true } });
    await auditTx(tx, {
      actorId: allowed.actor.userId,
      action: "legalOrder.infoAnswered",
      entityType: "LegalOrder",
      entityId: orderId,
      metadata: { caseId: found.caseId, addedDocVersionIds: add },
      environment,
      ...allowed.acting,
    });
    return { ok: true as const, status: updated.status };
  });
}

const MAX_ISSUED_BYTES = 10 * 1024 * 1024;

// The attorney uploads the issued version (spec §11, B15): ACCEPTED → ISSUED. A PDF the attorney made and
// signed, stored as it came (no working-draft label, no app header), origin ISSUED_BY_ATTORNEY, the
// attorney as author; the attorney's name (firm) and the date come from the profile and createdAt.
// It supersedes an earlier issued version of the same kind, so only the newest can be sent (dispatch.ts).
// Comments without an issued version go back through NEEDS_INFO (respondToOrder).
export async function issueDocument(
  userId: string | null,
  orderId: string,
  file: { type: string; bytes: Buffer },
  environment: AppEnvironment,
): Promise<{ ok: true; id: string } | Refusal<"NOT_FOUND" | "BAD_FILE"> | { ok: false; code: "WRONG_STATUS"; status: LegalOrderStatus }> {
  if (!userId) return { ok: false, code: "NOT_FOUND" };
  const found = await db.legalOrder.findFirst({ where: { id: orderId, attorneyUserId: userId }, select: { caseId: true } });
  if (!found) return { ok: false, code: "NOT_FOUND" };
  if (file.type !== "application/pdf" || file.bytes.length === 0 || file.bytes.length > MAX_ISSUED_BYTES) return { ok: false, code: "BAD_FILE" };
  const objectKey = `case/${found.caseId}/versions/${randomUUID()}.pdf`;
  await storage.put(objectKey, file.bytes, file.type);

  return db.$transaction(async (tx) => {
    // Case → LegalOrder, the repo's lock order.
    await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${found.caseId} FOR UPDATE`;
    const [row] = await tx.$queryRaw<{ status: LegalOrderStatus; scope: LegalOrderScope }[]>`
      SELECT status, scope FROM "LegalOrder" WHERE id = ${orderId} FOR UPDATE`;
    if (!(await attorneyFirm(tx, userId))) return { ok: false as const, code: "NOT_FOUND" as const };
    if (row.status !== "ACCEPTED") return { ok: false as const, code: "WRONG_STATUS" as const, status: row.status };

    const docType = ISSUED_DOC_TYPES[row.scope];
    const now = new Date();
    const last = await tx.documentVersion.findFirst({ where: { caseId: found.caseId, docType }, orderBy: { version: "desc" }, select: { version: true } });
    await tx.documentVersion.updateMany({ where: { caseId: found.caseId, docType, supersededAt: null }, data: { supersededAt: now } });
    const version = await tx.documentVersion.create({
      data: {
        caseId: found.caseId,
        docType,
        version: (last?.version ?? 0) + 1,
        authorUserId: userId,
        authorRole: "ATTORNEY",
        purpose: "LEGAL_ORDER",
        visibility: "ATTORNEY",
        origin: "ISSUED_BY_ATTORNEY",
        objectKey,
        sha256: sha256hex(file.bytes),
      },
      select: { id: true },
    });
    await issueDocumentLink(tx, version.id);
    await tx.legalOrder.update({ where: { id: orderId }, data: { status: "ISSUED", issuedDocVersionId: version.id } });
    await auditTx(tx, {
      actorId: userId,
      action: "legalOrder.issued",
      entityType: "LegalOrder",
      entityId: orderId,
      metadata: { caseId: found.caseId, documentVersionId: version.id, docType },
      environment,
    });
    return { ok: true as const, id: version.id };
  });
}

// Support's manual ČAK check (spec §4): VERIFIED or REJECTED, audited. Rejecting ends the attorney's
// reads on the next request (guard reads the profile on every call).
export async function verifyAttorney(
  userId: string,
  profileId: string,
  status: "VERIFIED" | "REJECTED",
  environment: AppEnvironment,
): Promise<{ ok: true } | Refusal<"FORBIDDEN" | "NOT_FOUND">> {
  if (!(await isSupport(userId))) return { ok: false, code: "FORBIDDEN" };
  if (!(await db.attorneyProfile.findUnique({ where: { id: profileId }, select: { id: true } }))) return { ok: false, code: "NOT_FOUND" };
  await db.$transaction(async (tx) => {
    await tx.attorneyProfile.update({ where: { id: profileId }, data: { status, verifiedById: userId, verifiedAt: new Date() } });
    await auditTx(tx, { actorId: userId, action: status === "VERIFIED" ? "attorney.verified" : "attorney.rejected", entityType: "AttorneyProfile", entityId: profileId, environment });
  });
  return { ok: true };
}

// ---------- reads for the screens ----------

export async function attorneyQueue(userId: string) {
  if (!(await isSupport(userId))) return null;
  return db.attorneyProfile.findMany({
    select: { id: true, cakNumber: true, firmName: true, status: true, verifiedAt: true, createdAt: true, user: { select: { email: true } } },
    orderBy: [{ status: "asc" }, { createdAt: "asc" }],
  });
}

// The card's Advokát tab: the case's orders, for anyone who reads the card.
export async function caseLegalOrders(userId: string, caseId: string) {
  const allowed = await guard(userId, "case.read", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const orders = await db.legalOrder.findMany({
    where: { caseId },
    select: {
      id: true,
      scope: true,
      status: true,
      sharedDocVersionIds: true,
      attorneyPriceNote: true,
      infoRequest: true,
      infoReply: true,
      issuedDocVersionId: true,
      createdAt: true,
      attorney: { select: { attorneyProfile: { select: { firmName: true, cakNumber: true } } } },
    },
    orderBy: { createdAt: "desc" },
  });
  return { ok: true as const, orders };
}

const ORDER_VIEW = {
  id: true,
  scope: true,
  status: true,
  sharedDocVersionIds: true,
  conflictDeclaredAt: true,
  attorneyPriceNote: true,
  infoRequest: true,
  infoReply: true,
  issuedDocVersionId: true,
  createdAt: true,
  case: { select: { reference: true } },
} satisfies Prisma.LegalOrderSelect;

// The attorney's own orders. Only the case reference and the shared versions, never the card.
export async function attorneyOrders(userId: string) {
  return db.legalOrder.findMany({ where: { attorneyUserId: userId }, select: ORDER_VIEW, orderBy: { createdAt: "desc" } });
}

export async function attorneyOrder(userId: string, orderId: string) {
  const order = await db.legalOrder.findFirst({ where: { id: orderId, attorneyUserId: userId }, select: { ...ORDER_VIEW, clientOrgId: true } });
  if (!order) return null;
  const [client, documents] = await Promise.all([
    db.organization.findUniqueOrThrow({ where: { id: order.clientOrgId }, select: { legalName: true } }),
    // A declined order has no right left: no document list either.
    db.documentVersion.findMany({ where: { id: { in: order.status === "DECLINED" ? [] : [...order.sharedDocVersionIds, ...(order.issuedDocVersionId ? [order.issuedDocVersionId] : [])] } }, select: { id: true, docType: true, version: true, origin: true }, orderBy: { createdAt: "asc" } }),
  ]);
  return { ...order, clientName: client.legalName, documents };
}
