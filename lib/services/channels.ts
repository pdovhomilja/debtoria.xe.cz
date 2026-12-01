import type { AppEnvironment, MessageKind, ModerationStatus, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { withAudit } from "@/lib/audit";
import { detectContact, parseStructured } from "@/lib/domain/message-kinds";
import { guard, purchasedAt, type Acting, type GuardFailure } from "@/lib/services/guard";
import { isSupport } from "@/lib/services/support";
import { notifyChannelMessage } from "@/lib/services/notify";
import { SHAREABLE_REDACTED, buyerSeesChannel, inForceWhere } from "@/lib/domain/visibility";

// Channels (spec §7, A12): one per offer and counterparty firm. Before U1 only structured messages
// (lib/domain/message-kinds.ts). After U1, free text and SHARED_REDACTED files wait for support;
// until approved only the author sees them, and a rejected one is never delivered. Nothing here is
// chargeable, whatever the firm's plan or credit (T12).

const NOT_FOUND = { ok: false, code: "NOT_FOUND" } as const;
const CHANNEL_CLOSED = { ok: false, code: "CHANNEL_CLOSED" } as const;
const MAX_BODY = 4000;
const ALREADY_DECIDED = new Error("ALREADY_DECIDED");

type Side = "OWNER" | "COUNTERPARTY";
type Opened = {
  ok: true;
  id: string;
  offerId: string;
  caseId: string;
  side: Side;
  otherOrgId: string;
  counterpartyOrgId: string;
  closed: boolean; // U06: another firm's deal on the offer was agreed; readable, no new messages
  acting: Acting;
};

// Who reads and writes: the firm on either side of the channel, asked of the guard on every call
// (target kind "channel": owner side on the case, counterparty on its firm). Anyone else: NOT_FOUND.
async function openChannel(userId: string | null, orgId: string, channelId: string): Promise<Opened | GuardFailure> {
  const allowed = await guard(userId, "channel.message", { kind: "channel", channelId, orgId });
  if (!allowed.ok) return allowed;
  const ch = await db.channel.findUniqueOrThrow({
    where: { id: channelId },
    select: { id: true, offerId: true, counterpartyOrgId: true, closedAt: true, offer: { select: { caseId: true, case: { select: { ownerOrgId: true } } } } },
  });
  const side: Side = orgId === ch.counterpartyOrgId ? "COUNTERPARTY" : "OWNER";
  return {
    ok: true,
    id: ch.id,
    offerId: ch.offerId,
    caseId: ch.offer.caseId,
    side,
    otherOrgId: side === "OWNER" ? ch.counterpartyOrgId : ch.offer.case.ownerOrgId,
    counterpartyOrgId: ch.counterpartyOrgId,
    closed: ch.closedAt !== null,
    acting: allowed.acting,
  };
}

// Approved redacted copies of the case the owner's side may attach (A14).
export async function shareableAttachments(userId: string | null, orgId: string, channelId: string) {
  const ch = await openChannel(userId, orgId, channelId);
  if (!ch.ok || ch.side !== "OWNER") return [];
  return db.documentVersion.findMany({
    where: { caseId: ch.caseId, ...SHAREABLE_REDACTED },
    select: { id: true, docType: true, version: true },
    orderBy: { createdAt: "asc" },
  });
}

// U1 for the pair: an AccessGrant both sides signed, not revoked, not expired. The scoped reads
// (debtor fields, documents) also re-check the reader: lib/services/access-grants.ts, guard().
export async function assessmentOpen(offerId: string, counterpartyOrgId: string, now = new Date()): Promise<boolean> {
  const n = await db.accessGrant.count({
    where: { offerId, granteeOrgId: counterpartyOrgId, ...inForceWhere(now) },
  });
  return n > 0;
}

// A message reaches a firm when it needs no moderation or support approved it; its author always sees it.
export const visibleTo = (orgId: string): Prisma.MessageWhereInput => ({ OR: [{ moderation: { in: ["NOT_NEEDED", "APPROVED"] } }, { authorOrgId: orgId }] });

const MESSAGE_SELECT = {
  id: true,
  kind: true,
  structuredType: true,
  values: true,
  body: true,
  attachmentDocVersionId: true,
  moderation: true,
  authorOrgId: true,
  createdAt: true,
} satisfies Prisma.MessageSelect;
type MessageRow = Prisma.MessageGetPayload<{ select: typeof MESSAGE_SELECT }>;

export type MessageView = {
  id: string;
  kind: MessageKind;
  structuredType: string | null;
  values: unknown;
  body: string | null;
  hasAttachment: boolean;
  mine: boolean;
  moderation?: ModerationStatus; // the author's own messages only
  createdAt: Date;
};

function view(m: MessageRow, orgId: string): MessageView {
  const mine = m.authorOrgId === orgId;
  return {
    id: m.id,
    kind: m.kind,
    structuredType: m.structuredType,
    values: m.values,
    body: m.body,
    hasAttachment: m.attachmentDocVersionId !== null,
    mine,
    ...(mine && { moderation: m.moderation }),
    createdAt: m.createdAt,
  };
}

export async function sendStructured(
  userId: string | null,
  orgId: string,
  channelId: string,
  input: unknown,
  environment: AppEnvironment,
): Promise<GuardFailure | typeof CHANNEL_CLOSED | { ok: false; code: "INVALID_STRUCTURED" } | { ok: true; messageId: string }> {
  const ch = await openChannel(userId, orgId, channelId);
  if (!ch.ok) return ch;
  if (ch.closed) return CHANNEL_CLOSED;
  const parsed = parseStructured(input);
  if (!parsed.ok) return parsed;
  const messageId = await withAudit(async (tx) => {
    const m = await tx.message.create({
      data: { channelId, authorOrgId: orgId, authorUserId: userId!, kind: "STRUCTURED", structuredType: parsed.type, values: parsed.values as Prisma.InputJsonObject, moderation: "NOT_NEEDED" },
      select: { id: true },
    });
    return {
      result: m.id,
      audit: { actorId: userId!, action: "channel.message", entityType: "Message", entityId: m.id, metadata: { kind: "STRUCTURED", structuredType: parsed.type }, environment, ...ch.acting },
    };
  });
  await notifyChannelMessage(ch.otherOrgId, channelId);
  return { ok: true, messageId };
}

// Free text and/or one SHARED_REDACTED version of the offer's case, only after U1. Goes to support.
export async function sendFree(
  userId: string | null,
  orgId: string,
  channelId: string,
  input: { body?: string; attachmentDocVersionId?: string },
  environment: AppEnvironment,
): Promise<GuardFailure | typeof CHANNEL_CLOSED | { ok: false; code: "STRUCTURED_ONLY" | "INVALID_MESSAGE" | "ATTACHMENT_NOT_SHAREABLE" } | { ok: true; messageId: string }> {
  const ch = await openChannel(userId, orgId, channelId);
  if (!ch.ok) return ch;
  if (ch.closed) return CHANNEL_CLOSED;
  if (!(await assessmentOpen(ch.offerId, ch.counterpartyOrgId))) return { ok: false, code: "STRUCTURED_ONLY" };
  const body = input.body?.trim() || null;
  if ((!body && !input.attachmentDocVersionId) || (body && body.length > MAX_BODY)) return { ok: false, code: "INVALID_MESSAGE" };
  if (input.attachmentDocVersionId) {
    const shareable = await db.documentVersion.count({
      where: { id: input.attachmentDocVersionId, caseId: ch.caseId, ...SHAREABLE_REDACTED },
    });
    if (!shareable) return { ok: false, code: "ATTACHMENT_NOT_SHAREABLE" };
  }
  const flagged = body ? detectContact(body) : false;
  const messageId = await withAudit(async (tx) => {
    const m = await tx.message.create({
      data: { channelId, authorOrgId: orgId, authorUserId: userId!, kind: "FREE", body, attachmentDocVersionId: input.attachmentDocVersionId, moderation: "PENDING", flagged },
      select: { id: true },
    });
    return {
      result: m.id,
      audit: { actorId: userId!, action: "channel.message", entityType: "Message", entityId: m.id, metadata: { kind: "FREE", flagged, attachment: !!input.attachmentDocVersionId }, environment, ...ch.acting },
    };
  });
  return { ok: true, messageId };
}

export async function listMessages(
  userId: string | null,
  orgId: string,
  channelId: string,
): Promise<GuardFailure | { ok: true; side: Side; assessment: boolean; messages: MessageView[] }> {
  const ch = await openChannel(userId, orgId, channelId);
  if (!ch.ok) return ch;
  const rows = await db.message.findMany({ where: { channelId, ...visibleTo(orgId) }, select: MESSAGE_SELECT, orderBy: { createdAt: "asc" } });
  return { ok: true, side: ch.side, assessment: await assessmentOpen(ch.offerId, ch.counterpartyOrgId), messages: rows.map((m) => view(m, orgId)) };
}

async function visibleMessage(userId: string | null, orgId: string, messageId: string) {
  if (!userId) return { ok: false as const, code: "UNAUTHENTICATED" as const };
  const m = await db.message.findUnique({ where: { id: messageId }, select: { ...MESSAGE_SELECT, channelId: true, attachment: { select: { id: true, objectKey: true } } } });
  if (!m) return NOT_FOUND;
  const ch = await openChannel(userId, orgId, m.channelId);
  if (!ch.ok) return ch.code === "UNAUTHENTICATED" ? ch : NOT_FOUND;
  if (m.authorOrgId !== orgId && m.moderation !== "NOT_NEEDED" && m.moderation !== "APPROVED") return NOT_FOUND;
  return { ok: true as const, m, ch };
}

export async function readMessage(userId: string | null, orgId: string, messageId: string): Promise<GuardFailure | { ok: true; message: MessageView }> {
  const r = await visibleMessage(userId, orgId, messageId);
  if (!r.ok) return r;
  return { ok: true, message: view(r.m, orgId) };
}

// The file of a delivered message. The counterparty reads it only while U1 is in force. Logged.
export async function openAttachment(
  userId: string | null,
  orgId: string,
  messageId: string,
  environment: AppEnvironment,
): Promise<GuardFailure | { ok: true; documentVersionId: string; objectKey: string }> {
  const r = await visibleMessage(userId, orgId, messageId);
  if (!r.ok) return r;
  if (!r.m.attachment) return NOT_FOUND;
  if (r.ch.side === "COUNTERPARTY" && !(await assessmentOpen(r.ch.offerId, r.ch.counterpartyOrgId))) return NOT_FOUND;
  const { id, objectKey } = r.m.attachment;
  await withAudit(async (tx) => {
    await tx.exportLog.create({ data: { userId: userId!, orgId, documentVersionId: id, kind: "channel.attachment" } });
    return { result: undefined, audit: { actorId: userId!, action: "channel.attachment", entityType: "DocumentVersion", entityId: id, environment, ...r.ch.acting } };
  });
  return { ok: true, documentVersionId: id, objectKey };
}

// Everything the firm may see in its channels (as owner or counterparty), and nothing else. Logged.
export async function exportChannels(
  userId: string | null,
  orgId: string,
  environment: AppEnvironment,
): Promise<GuardFailure | { ok: true; channels: { id: string; offerId: string; messages: MessageView[] }[] }> {
  const allowed = await guard(userId, "channel.message", { kind: "org", orgId });
  if (!allowed.ok) return allowed;
  const rows = await db.channel.findMany({
    where: { OR: [{ counterpartyOrgId: orgId }, { offer: { case: { ownerOrgId: orgId } } }], offer: { case: { deletedAt: null } } },
    select: {
      id: true,
      offerId: true,
      counterpartyOrgId: true,
      createdAt: true,
      offer: { select: { caseId: true } },
      messages: { where: visibleTo(orgId), select: MESSAGE_SELECT, orderBy: { createdAt: "asc" } },
    },
    orderBy: { createdAt: "asc" },
  });
  // D05: of a bought case's channels opened before the purchase, the buyer exports only its own.
  const bought = new Map<string, Date | null>();
  for (const c of rows) if (!bought.has(c.offer.caseId)) bought.set(c.offer.caseId, await purchasedAt(c.offer.caseId, orgId));
  const seen = rows.filter((c) => buyerSeesChannel(c, orgId, bought.get(c.offer.caseId)!));
  await withAudit(async (tx) => {
    await tx.exportLog.create({ data: { userId: userId!, orgId, kind: "channel.export" } });
    return { result: undefined, audit: { actorId: userId!, action: "channel.export", entityType: "Organization", entityId: orgId, environment, ...allowed.acting } };
  });
  return { ok: true, channels: seen.map((c) => ({ id: c.id, offerId: c.offerId, messages: c.messages.map((m) => view(m, orgId)) })) };
}

// Support's queue at /admin/moderace: contact-looking messages first, then oldest first.
export async function moderationQueue(userId: string) {
  if (!(await isSupport(userId))) return { ok: false as const, code: "FORBIDDEN" as const };
  const messages = await db.message.findMany({
    where: { moderation: "PENDING" },
    select: { id: true, channelId: true, body: true, attachmentDocVersionId: true, flagged: true, createdAt: true },
    orderBy: [{ flagged: "desc" }, { createdAt: "asc" }],
  });
  return { ok: true as const, messages };
}

// PENDING → APPROVED (delivered, the other side is notified) or REJECTED (never delivered). Final.
export async function moderateMessage(
  userId: string,
  messageId: string,
  decision: "APPROVED" | "REJECTED",
  environment: AppEnvironment,
): Promise<{ ok: true } | { ok: false; code: "FORBIDDEN" | "NOT_FOUND" | "ALREADY_DECIDED" }> {
  if (!(await isSupport(userId))) return { ok: false, code: "FORBIDDEN" };
  const m = await db.message.findUnique({
    where: { id: messageId },
    select: { channelId: true, authorOrgId: true, moderation: true, channel: { select: { counterpartyOrgId: true, offer: { select: { case: { select: { ownerOrgId: true } } } } } } },
  });
  if (!m) return { ok: false, code: "NOT_FOUND" };
  if (m.moderation !== "PENDING") return { ok: false, code: "ALREADY_DECIDED" };
  try {
    await withAudit(async (tx) => {
      const { count } = await tx.message.updateMany({ where: { id: messageId, moderation: "PENDING" }, data: { moderation: decision, moderatedById: userId, moderatedAt: new Date() } });
      if (count !== 1) throw ALREADY_DECIDED; // a concurrent decision won; roll back this audit row
      return { result: undefined, audit: { actorId: userId, actorRole: "SUPPORT", action: `channel.moderate.${decision}`, entityType: "Message", entityId: messageId, environment } };
    });
  } catch (e) {
    if (e === ALREADY_DECIDED) return { ok: false, code: "ALREADY_DECIDED" };
    throw e;
  }
  if (decision === "APPROVED") {
    const ownerOrgId = m.channel.offer.case.ownerOrgId;
    await notifyChannelMessage(m.authorOrgId === ownerOrgId ? m.channel.counterpartyOrgId : ownerOrgId, m.channelId);
  }
  return { ok: true };
}

// The file of a PENDING message, for support's decision. Anyone else, or a decided message: null.
export async function moderationAttachment(userId: string, messageId: string, environment: AppEnvironment) {
  if (!(await isSupport(userId))) return null;
  const m = await db.message.findFirst({ where: { id: messageId, moderation: "PENDING" }, select: { attachment: { select: { id: true, objectKey: true } } } });
  if (!m?.attachment) return null;
  const { id, objectKey } = m.attachment;
  await withAudit(async () => ({
    result: undefined,
    audit: { actorId: userId, actorRole: "SUPPORT", action: "channel.moderate.openAttachment", entityType: "DocumentVersion", entityId: id, environment },
  }));
  return { documentVersionId: id, objectKey };
}
