import type { AppEnvironment, ManageStage, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx } from "@/lib/audit";
import { sha256hex } from "@/lib/ids";
import { storage } from "@/lib/providers/storage";
import { emailProvider } from "@/lib/providers";
import type { EmailProvider } from "@/lib/providers/types";
import { guard, type GuardFailure } from "@/lib/services/guard";
import { ISSUED_DOC_TYPES, earliestFilingDate } from "@/lib/domain/presuit";
import { assertManageTransition, manageTransitions } from "@/lib/domain/manage-stage";
import { generateDocument } from "@/lib/services/documents";
import type { TemplateLanguage } from "@/lib/templates/layout";

type SendResult =
  | { ok: true; dispatchId: string; replay?: true }
  | GuardFailure
  | { ok: false; code: "NOT_SENDABLE" } // not the current sendable version of its kind on the case
  | { ok: false; code: "NOT_ISSUED" } // a pre-suit version the attorney did not issue (working draft, B15)
  | { ok: false; code: "NO_RECIPIENT" } // the debtor has no e-mail address on record
  | { ok: false; code: "DISPUTED" } // a dispute stops debtor messages until resumed (spec §6)
  | { ok: false; code: "WRONG_STAGE" }
  | { ok: false; code: "SENDING" } // a repeat of a click whose send is still running
  | { ok: false; code: "SEND_FAILED" };

// What each owner's click sends: the version's docType, the stage the case moves to once the provider
// accepts it, and the e-mail wording. `audit` prefixes the queued/sent/failed audit actions.
type Sendable = { docType: string; to: ManageStage; audit: string; subject: string; text: (ref: string) => string; file: string };
const REMINDER: Sendable = {
  docType: "reminder",
  to: "REMINDED",
  audit: "reminder",
  subject: "Upomínka",
  text: (ref) => `Dobrý den,\n\nv příloze zasíláme upomínku k pohledávce ${ref}. Pravost dokumentu ověříte QR kódem v dokumentu.\n`,
  file: "upominka",
};
// § 142a OSŘ: only the version the attorney issued in a legal order (spec O12, B15).
const PRESUIT: Sendable = {
  docType: ISSUED_DOC_TYPES.REVIEW_PRESUIT,
  to: "PRESUIT_SENT",
  audit: "presuit",
  subject: "Předžalobní výzva",
  text: (ref) => `Dobrý den,\n\nv příloze zasíláme předžalobní výzvu podle § 142a občanského soudního řádu k pohledávce ${ref}.\n`,
  file: "predzalobni-vyzva",
};

// "Odeslat upomínku" (B09): only the owner's click sends. The click's idempotency key is the Dispatch
// key: the first call writes a QUEUED row (with its audit row) under the Case lock, a repeat (double
// click) sends nothing and reports that row's outcome: SENDING while QUEUED, SEND_FAILED if it failed. The e-mail carries the stored bytes of the version, so contentSha256 is the hash of
// what went out and equals DocumentVersion.sha256. The provider runs outside the transaction; its
// message ID makes the row ACCEPTED and moves the case ACTIVE → REMINDED.
export function sendReminder(userId: string | null, versionId: string, idempotencyKey: string, environment: AppEnvironment, email: EmailProvider = emailProvider()): Promise<SendResult> {
  return sendVersion(REMINDER, userId, versionId, idempotencyKey, environment, email);
}

// "Odeslat předžalobní výzvu" (B15): the same click and evidence as the reminder, for the current
// attorney-issued pre-suit version only; the working draft → NOT_ISSUED. Moves PRESUIT_DRAFTED → PRESUIT_SENT;
// the card then shows the earliest filing day (caseDispatches). The lawsuit has no send: issue-only.
export function sendPresuit(userId: string | null, versionId: string, idempotencyKey: string, environment: AppEnvironment, email: EmailProvider = emailProvider()): Promise<SendResult> {
  return sendVersion(PRESUIT, userId, versionId, idempotencyKey, environment, email);
}

async function sendVersion(
  kind: Sendable,
  userId: string | null,
  versionId: string,
  idempotencyKey: string,
  environment: AppEnvironment,
  email: EmailProvider,
): Promise<SendResult> {
  const v = await db.documentVersion.findFirst({
    where: { id: versionId, case: { deletedAt: null } },
    select: { caseId: true, docType: true, origin: true, objectKey: true, supersededAt: true },
  });
  if (!v) return { ok: false, code: "NOT_FOUND" };
  const allowed = await guard(userId, "dispatch.send", { kind: "case", caseId: v.caseId });
  if (!allowed.ok) return allowed;
  const { actor, acting } = allowed;
  if (kind === PRESUIT && v.docType.startsWith("presuit") && v.origin !== "ISSUED_BY_ATTORNEY") return { ok: false, code: "NOT_ISSUED" };
  if (v.docType !== kind.docType || v.supersededAt) return { ok: false, code: "NOT_SENDABLE" };
  const file = await storage.get(v.objectKey);
  const notice = await gdprNoticeFor(v.caseId);

  const queued = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "Case" WHERE id = ${v.caseId} FOR UPDATE`;
    const seen = await tx.dispatch.findUnique({ where: { idempotencyKey }, select: { id: true, documentVersionId: true, status: true } });
    if (seen) {
      if (seen.documentVersionId !== versionId) return { ok: false as const, code: "NOT_FOUND" as const };
      if (seen.status === "QUEUED") return { ok: false as const, code: "SENDING" as const };
      if (seen.status === "FAILED") return { ok: false as const, code: "SEND_FAILED" as const };
      return { ok: true as const, dispatchId: seen.id, replay: true as const };
    }
    const c = await tx.case.findUniqueOrThrow({ where: { id: v.caseId }, select: { reference: true, manageStage: true, disputeState: true, debtor: { select: { email: true } } } });
    if (c.disputeState === "DISPUTED") return { ok: false as const, code: "DISPUTED" as const };
    // Sendable where the case is at the target stage already or the stage machine allows the move there.
    if (c.manageStage !== kind.to && !manageTransitions[c.manageStage].includes(kind.to)) return { ok: false as const, code: "WRONG_STAGE" as const };
    if (!c.debtor.email) return { ok: false as const, code: "NO_RECIPIENT" as const };
    // Re-checked under the Case lock: a send that started meanwhile may carry the notice already.
    const gdprNotice = notice && (await tx.dispatch.count({ where: NOTICE_CARRIED(v.caseId) })) === 0 ? notice : null;
    const row = await tx.dispatch.create({
      data: { documentVersionId: versionId, channel: "EMAIL", recipient: c.debtor.email, contentSha256: sha256hex(file.content), status: "QUEUED", idempotencyKey, gdprNoticeId: gdprNotice?.id },
      select: { id: true },
    });
    await auditTx(tx, {
      actorId: actor.userId,
      action: `${kind.audit}.queued`,
      entityType: "Dispatch",
      entityId: row.id,
      environment,
      ...acting,
      metadata: { caseId: v.caseId, documentVersionId: versionId, provider: email.name, gdprNoticeId: gdprNotice?.id ?? null },
    });
    return { ok: true as const, dispatchId: row.id, reference: c.reference, recipient: c.debtor.email, gdprNotice };
  });
  if (!queued.ok || "replay" in queued) return queued;

  const ext = v.objectKey.slice(v.objectKey.lastIndexOf(".") + 1);
  let providerRef: string | null = null;
  try {
    ({ providerRef } = await email.send({
      to: queued.recipient,
      subject: `${kind.subject} ${queued.reference}`,
      text: kind.text(queued.reference),
      attachments: [
        { filename: `${kind.file}-${queued.reference}.${ext}`, content: file.content, contentType: file.contentType },
        ...(queued.gdprNotice ? [{ filename: `pouceni-gdpr-${queued.reference}.${queued.gdprNotice.ext}`, content: queued.gdprNotice.content, contentType: queued.gdprNotice.contentType }] : []),
      ],
      idempotencyKey,
    }));
  } catch (e) {
    // No error message: SMTP errors often quote the recipient address (logs stay PII-free, docs/11).
    console.error(`[dispatch] ${email.name} send failed for ${queued.dispatchId}: ${(e as Error).name}`);
  }

  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "Case" WHERE id = ${v.caseId} FOR UPDATE`;
    const c = await tx.case.findUniqueOrThrow({ where: { id: v.caseId }, select: { manageStage: true } });
    const moved = providerRef !== null && c.manageStage !== kind.to;
    if (moved) assertManageTransition(c.manageStage, kind.to);
    await tx.dispatch.update({ where: { id: queued.dispatchId }, data: providerRef ? { status: "ACCEPTED", providerRef } : { status: "FAILED" } });
    if (moved) await tx.case.update({ where: { id: v.caseId }, data: { manageStage: kind.to } });
    await auditTx(tx, {
      actorId: actor.userId,
      action: `${kind.audit}.${providerRef ? "sent" : "failed"}`,
      entityType: "Dispatch",
      entityId: queued.dispatchId,
      environment,
      ...acting,
      metadata: { caseId: v.caseId, documentVersionId: versionId, provider: email.name, ...(moved && { manageStage: kind.to }) },
    });
  });
  return providerRef ? { ok: true, dispatchId: queued.dispatchId } : { ok: false, code: "SEND_FAILED" };
}

// GDPR art. 14 (E06): the debtor's data did not come from the debtor, so the first contact carries the
// information notice (the existing GDPR_NOTICE template, controller = the owner firm). A case whose
// debtor already got it (an e-mail with the notice that is queued, accepted or delivered) needs none; a
// failed or bounced one did not reach the debtor, so the next send carries it again. The notice is
// rendered once per case and reused.
const NOTICE_CARRIED = (caseId: string): Prisma.DispatchWhereInput => ({
  gdprNoticeId: { not: null },
  status: { in: ["QUEUED", "ACCEPTED", "DELIVERED"] },
  documentVersion: { caseId },
});

async function gdprNoticeFor(caseId: string) {
  if ((await db.dispatch.count({ where: NOTICE_CARRIED(caseId) })) > 0) return null;
  const doc =
    (await db.generatedDocument.findFirst({ where: { caseId, type: "GDPR_NOTICE", sha256: { not: "" } }, orderBy: { createdAt: "asc" }, select: { id: true, objectKey: true } })) ??
    (await newGdprNotice(caseId));
  const file = await storage.get(doc.objectKey);
  return { id: doc.id, content: file.content, contentType: file.contentType, ext: doc.objectKey.slice(doc.objectKey.lastIndexOf(".") + 1) };
}

async function newGdprNotice(caseId: string) {
  const c = await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { reference: true, jurisdiction: true, language: true, ownerOrg: { select: { legalName: true } }, debtor: { select: { name: true } } } });
  const language: TemplateLanguage = c.language === "SK" || c.language === "EN" ? c.language : "CS";
  return generateDocument({
    caseId,
    type: "GDPR_NOTICE",
    language,
    countryCode: c.jurisdiction,
    inputs: { controllerName: c.ownerOrg.legalName, processorName: "Debtoria", debtorName: c.debtor.name, caseReference: c.reference },
  });
}

// A bounce or complaint from the e-mail provider (E02): the accepted (or already delivered) e-mail with
// this Message-ID becomes BOUNCED. A bounce never counts as delivery: BOUNCED is not evidence, opens no
// debtor link and shows no filing day. Unknown IDs and repeats change nothing.
export async function recordEmailBounce(messageId: string, kind: "bounce" | "complaint", environment: AppEnvironment): Promise<{ matched: boolean }> {
  return db.$transaction(async (tx) => {
    const d = await tx.dispatch.findFirst({ where: { channel: "EMAIL", providerRef: messageId }, select: { id: true } });
    if (!d) return { matched: false };
    const changed = await tx.dispatch.updateMany({ where: { id: d.id, status: { in: ["ACCEPTED", "DELIVERED"] } }, data: { status: "BOUNCED" } });
    if (changed.count === 1) await auditTx(tx, { action: "email.bounced", entityType: "Dispatch", entityId: d.id, environment, metadata: { kind } });
    return { matched: true };
  });
}

// The sandbox outbox (/admin/outbox): newest first. The page checks the support role.
export function listOutbox() {
  return db.outboxEmail.findMany({ orderBy: { createdAt: "desc" }, take: 200 });
}

export type OutboxAttachment = { filename: string; contentType: string; size: number; sha256: string };

// Dispatches of a case's documents for its Dokumenty tab, newest first; anyone who may read the case.
export async function caseDispatches(userId: string | null, caseId: string) {
  const allowed = await guard(userId, "case.read", { kind: "case", caseId });
  if (!allowed.ok) return [];
  const rows = await db.dispatch.findMany({
    where: { documentVersion: { caseId } },
    orderBy: { at: "desc" },
    select: { id: true, channel: true, recipient: true, status: true, contentSha256: true, at: true, gdprNoticeId: true, documentVersion: { select: { id: true, docType: true, version: true } } },
  });
  // § 142a: a sent pre-suit demand shows the earliest filing day (B15 sends it); a bounced one does not (E02).
  return rows.map((d) => ({ ...d, earliestFiling: d.documentVersion.docType.startsWith("presuit") && (d.status === "ACCEPTED" || d.status === "DELIVERED") ? earliestFilingDate(d.at) : null }));
}
