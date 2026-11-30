import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { AppEnvironment } from "@prisma/client";
import { db } from "@/lib/db";
import { env } from "@/lib/env";
import { audit, auditTx, withAudit } from "@/lib/audit";
import { emailProvider } from "@/lib/providers";
import { storage } from "@/lib/providers/storage";
import type { EmailProvider } from "@/lib/providers/types";
import { verifyDebtorToken } from "@/lib/domain/debtor-token";
import { isIban, spayd, variableSymbol } from "@/lib/domain/spayd";
import { sha256hex } from "@/lib/ids";
import { caseInterest, pragueToday } from "@/lib/services/interest";
import { SENT_TO_DEBTOR } from "@/lib/services/document-links";
import { guard, type GuardFailure } from "@/lib/services/guard";
import { notifyOrgUsers } from "@/lib/services/notify";

// Debtor portal v2 (B10, spec §3 rule 4, O13). The debtor reaches /d/<token> with the QR of a letter
// sent to them (DocumentLink of a dispatched version) or a legacy portal token. The page shows only
// what the letter shows plus the payee's payment instructions; Debtoria never takes the money. "Zaplatil
// jsem" records a PaymentNotice and nothing else. Instalment requests, disputes and the debtor's
// documents need an e-mail code sent to the debtor's recorded address.

// The cookie that holds the grant of a verified code (httpOnly, 30 minutes).
export const DEBTOR_GRANT_COOKIE = "debtor_grant";

const OTP_TTL_MS = 15 * 60_000;
const OTP_MAX_ATTEMPTS = 5;
const OTP_MAX_PER_WINDOW = 3; // codes per case within OTP_TTL_MS
const GRANT_TTL_MS = 30 * 60_000;
const NOTICE_REPEAT_MS = 10 * 60_000; // a second "Zaplatil jsem" within this is the same notice

/**
 * Legacy portal token: the HMAC signature/expiry must verify AND the DebtorAccessToken row must exist,
 * match the same case, and not be expired. Returns the caseId, or null.
 *
 * Exported for app/[locale]/sign/[requestId]: a revoked/deleted DebtorAccessToken row must block
 * signing even if the HMAC token is still valid.
 */
export async function validateToken(token: string): Promise<string | null> {
  const verified = verifyDebtorToken(token, env.SESSION_SECRET);
  if (!verified) return null;

  const row = await db.debtorAccessToken.findUnique({ where: { tokenHash: sha256hex(token) } });
  if (!row || row.caseId !== verified.caseId || row.expiresAt < new Date()) return null;

  return verified.caseId;
}

// The case behind a debtor token: the QR of a live letter that went out to the debtor, else a legacy token.
async function debtorCaseId(token: string): Promise<string | null> {
  const link = await db.documentLink.findFirst({
    where: { tokenHash: sha256hex(token), revokedAt: null, documentVersion: { supersededAt: null, case: { deletedAt: null }, ...SENT_TO_DEBTOR } },
    select: { documentVersion: { select: { caseId: true } } },
  });
  if (link) return link.documentVersion.caseId;
  const caseId = await validateToken(token);
  if (!caseId) return null;
  return (await db.case.findFirst({ where: { id: caseId, deletedAt: null }, select: { id: true } }))?.id ?? null;
}

const kc = (h: number) => `${Math.trunc(h / 100)}.${String(h % 100).padStart(2, "0")}`;
const debtorAudit = (action: string, entityType: string, entityId: string, caseId: string, environment: AppEnvironment, metadata: Record<string, string | number> = {}) => ({
  actorRole: "debtor",
  action,
  entityType,
  entityId,
  environment,
  metadata: { caseId, ...metadata },
});

// ---------- the letter ----------

export type DebtorLetter = {
  reference: string;
  creditorName: string;
  currency: string;
  disputed: boolean;
  items: { sourceId: string | null; dueDate: string | null; principal: string }[];
  total: string | null; // null = a repo rate is missing, so there is no number (spec §10 rule 1)
  payment: { iban: string; vs: string | null; amount: string; spayd: string } | null; // null = nothing due or no payee account
  canVerify: boolean; // the debtor has an e-mail address on record for the code
};

export async function readDebtorLetter(token: string): Promise<DebtorLetter | null> {
  const caseId = await debtorCaseId(token);
  if (!caseId) return null;
  const c = await db.case.findUniqueOrThrow({
    where: { id: caseId },
    select: { reference: true, currency: true, payeeIban: true, disputeState: true, ownerOrg: { select: { legalName: true } }, debtor: { select: { email: true } } },
  });
  const r = await caseInterest(db, caseId, pragueToday());
  const total = r.ok ? r.balance.total : null;
  const vs = variableSymbol(c.reference);
  return {
    reference: c.reference,
    creditorName: c.ownerOrg.legalName,
    currency: c.currency,
    disputed: c.disputeState === "DISPUTED",
    items: r.items.map((i) => ({ sourceId: i.sourceId, dueDate: i.dueDate, principal: kc(i.principal) })),
    total: total === null ? null : kc(total),
    payment:
      total && c.payeeIban
        ? { iban: c.payeeIban, vs, amount: kc(total), spayd: spayd({ iban: c.payeeIban, amount: total, currency: c.currency, vs, message: c.reference }) }
        : null,
    canVerify: !!c.debtor.email,
  };
}

// ---------- "Zaplatil jsem" ----------

export async function notifyDebtorPayment(
  token: string,
  environment: AppEnvironment,
): Promise<{ ok: true; replay?: true } | { ok: false; code: "NOT_FOUND" | "NOTHING_DUE" }> {
  const caseId = await debtorCaseId(token);
  if (!caseId) return { ok: false, code: "NOT_FOUND" };
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "Case" WHERE id = ${caseId} FOR UPDATE`;
    const recent = await tx.paymentNotice.findFirst({ where: { caseId, createdAt: { gt: new Date(Date.now() - NOTICE_REPEAT_MS) } }, select: { id: true } });
    if (recent) return { ok: true as const, replay: true as const };
    const r = await caseInterest(tx, caseId, pragueToday());
    if (!r.ok || r.balance.total === 0) return { ok: false as const, code: "NOTHING_DUE" as const };
    const c = await tx.case.findUniqueOrThrow({ where: { id: caseId }, select: { currency: true } });
    const notice = await tx.paymentNotice.create({ data: { caseId, amount: kc(r.balance.total), currency: c.currency }, select: { id: true } });
    await auditTx(tx, debtorAudit("debtor.payment_notice", "PaymentNotice", notice.id, caseId, environment));
    return { ok: true as const };
  });
}

// ---------- e-mail code ----------

export async function sendDebtorOtp(
  token: string,
  environment: AppEnvironment,
  email: EmailProvider = emailProvider(),
): Promise<{ ok: true } | { ok: false; code: "NOT_FOUND" | "NO_EMAIL" | "TOO_MANY" | "SEND_FAILED" }> {
  const caseId = await debtorCaseId(token);
  if (!caseId) return { ok: false, code: "NOT_FOUND" };
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const queued = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "Case" WHERE id = ${caseId} FOR UPDATE`;
    const c = await tx.case.findUniqueOrThrow({ where: { id: caseId }, select: { reference: true, debtor: { select: { email: true } } } });
    if (!c.debtor.email) return { ok: false as const, code: "NO_EMAIL" as const };
    const recent = await tx.debtorOtp.count({ where: { caseId, createdAt: { gt: new Date(Date.now() - OTP_TTL_MS) } } });
    if (recent >= OTP_MAX_PER_WINDOW) return { ok: false as const, code: "TOO_MANY" as const };
    const row = await tx.debtorOtp.create({
      data: { caseId, codeHash: sha256hex(`${caseId}:${code}`), expiresAt: new Date(Date.now() + OTP_TTL_MS) },
      select: { id: true },
    });
    await auditTx(tx, debtorAudit("debtor.otp_sent", "DebtorOtp", row.id, caseId, environment, { provider: email.name }));
    return { ok: true as const, id: row.id, to: c.debtor.email, reference: c.reference };
  });
  if (!queued.ok) return queued;
  try {
    await email.send({
      to: queued.to,
      subject: `Ověřovací kód k pohledávce ${queued.reference}`,
      text: `Dobrý den,\n\nváš ověřovací kód je ${code}. Platí 15 minut.\n\nPokud jste o kód nežádali, zprávu ignorujte.\n`,
      attachments: [],
      idempotencyKey: `otp-${queued.id}`,
    });
  } catch (e) {
    console.error(`[debtor] ${email.name} OTP send failed for ${queued.id}: ${(e as Error).name}`);
    return { ok: false, code: "SEND_FAILED" };
  }
  return { ok: true };
}

export async function verifyDebtorOtp(
  token: string,
  code: string,
  environment: AppEnvironment,
): Promise<{ ok: true; grant: string } | { ok: false; code: "NOT_FOUND" | "EXPIRED" | "LOCKED" | "WRONG_CODE" }> {
  const caseId = await debtorCaseId(token);
  if (!caseId) return { ok: false, code: "NOT_FOUND" };
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "Case" WHERE id = ${caseId} FOR UPDATE`;
    const row = await tx.debtorOtp.findFirst({ where: { caseId, usedAt: null }, orderBy: { createdAt: "desc" } });
    if (!row || row.expiresAt < new Date()) return { ok: false as const, code: "EXPIRED" as const };
    if (row.attempts >= OTP_MAX_ATTEMPTS) return { ok: false as const, code: "LOCKED" as const };
    const right = timingSafeEqual(Buffer.from(sha256hex(`${caseId}:${code.trim()}`)), Buffer.from(row.codeHash));
    if (!right) {
      await tx.debtorOtp.update({ where: { id: row.id }, data: { attempts: { increment: 1 } } });
      await auditTx(tx, debtorAudit("debtor.otp_failed", "DebtorOtp", row.id, caseId, environment));
      return { ok: false as const, code: row.attempts + 1 >= OTP_MAX_ATTEMPTS ? ("LOCKED" as const) : ("WRONG_CODE" as const) };
    }
    const grant = randomBytes(32).toString("base64url");
    await tx.debtorOtp.update({ where: { id: row.id }, data: { usedAt: new Date(), grantHash: sha256hex(grant), grantUntil: new Date(Date.now() + GRANT_TTL_MS) } });
    await auditTx(tx, debtorAudit("debtor.otp_verified", "DebtorOtp", row.id, caseId, environment));
    return { ok: true as const, grant };
  });
}

type Refusal = { ok: false; code: "NOT_FOUND" | "OTP_REQUIRED" };

// The case behind the token, if the grant from a verified code belongs to it and still runs.
async function grantedCaseId(token: string, grant: string | null | undefined): Promise<{ ok: true; caseId: string } | Refusal> {
  const caseId = await debtorCaseId(token);
  if (!caseId) return { ok: false, code: "NOT_FOUND" };
  if (!grant) return { ok: false, code: "OTP_REQUIRED" };
  const row = await db.debtorOtp.findUnique({ where: { grantHash: sha256hex(grant) }, select: { caseId: true, grantUntil: true } });
  if (!row || row.caseId !== caseId || !row.grantUntil || row.grantUntil < new Date()) return { ok: false, code: "OTP_REQUIRED" };
  return { ok: true, caseId };
}

export async function hasDebtorGrant(token: string, grant: string | null | undefined): Promise<boolean> {
  return (await grantedCaseId(token, grant)).ok;
}

// ---------- requests ----------

export const instalmentRequestSchema = z.object({
  instalments: z.coerce.number().int().min(2).max(24),
  message: z.string().trim().min(1).max(2000),
});
export const disputeSchema = z.object({ message: z.string().trim().min(1).max(2000) });

// An instalment request lands on the card; no schedule, promise or document is created.
export async function requestInstalments(
  token: string,
  grant: string | null | undefined,
  input: unknown,
  environment: AppEnvironment,
): Promise<{ ok: true } | Refusal | { ok: false; code: "INVALID" }> {
  const g = await grantedCaseId(token, grant);
  if (!g.ok) return g;
  const parsed = instalmentRequestSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "INVALID" };
  const { caseId } = g;
  const owner = await db.$transaction(async (tx) => {
    const req = await tx.debtorRequest.create({ data: { caseId, kind: "INSTALMENTS", ...parsed.data }, select: { id: true } });
    await auditTx(tx, debtorAudit("debtor.instalments_requested", "DebtorRequest", req.id, caseId, environment, { instalments: parsed.data.instalments }));
    return tx.case.findUniqueOrThrow({ where: { id: caseId }, select: { ownerOrgId: true, reference: true } });
  });
  await notifyOrgUsers(owner.ownerOrgId, "debtor.request", { caseId, reference: owner.reference });
  return { ok: true };
}

// A dispute sets disputeState = DISPUTED, which stops escalation and debtor messages until the owner resumes (spec §6).
export async function disputeDebt(
  token: string,
  grant: string | null | undefined,
  input: unknown,
  environment: AppEnvironment,
): Promise<{ ok: true } | Refusal | { ok: false; code: "INVALID" }> {
  const g = await grantedCaseId(token, grant);
  if (!g.ok) return g;
  const parsed = disputeSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "INVALID" };
  const { caseId } = g;
  const owner = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "Case" WHERE id = ${caseId} FOR UPDATE`;
    const req = await tx.debtorRequest.create({ data: { caseId, kind: "DISPUTE", message: parsed.data.message }, select: { id: true } });
    const c = await tx.case.update({ where: { id: caseId }, data: { disputeState: "DISPUTED" }, select: { ownerOrgId: true, reference: true } });
    await auditTx(tx, debtorAudit("debtor.disputed", "DebtorRequest", req.id, caseId, environment, { disputeState: "DISPUTED" }));
    return c;
  });
  await notifyOrgUsers(owner.ownerOrgId, "debtor.request", { caseId, reference: owner.reference });
  return { ok: true };
}

// ---------- the debtor's documents ----------

export async function debtorDocuments(
  token: string,
  grant: string | null | undefined,
): Promise<{ ok: true; value: { id: string; docType: string; version: number; sentAt: Date }[] } | Refusal> {
  const g = await grantedCaseId(token, grant);
  if (!g.ok) return g;
  const rows = await db.documentVersion.findMany({
    where: { caseId: g.caseId, ...SENT_TO_DEBTOR },
    select: { id: true, docType: true, version: true, dispatches: { where: SENT_TO_DEBTOR.dispatches.some, select: { at: true }, orderBy: { at: "asc" }, take: 1 } },
    orderBy: { createdAt: "desc" },
  });
  return { ok: true, value: rows.map((r) => ({ id: r.id, docType: r.docType, version: r.version, sentAt: r.dispatches[0].at })) };
}

export async function debtorDocumentFile(
  token: string,
  grant: string | null | undefined,
  versionId: string,
  environment: AppEnvironment,
): Promise<{ ok: true; content: Buffer; contentType: string; fileName: string } | Refusal> {
  const g = await grantedCaseId(token, grant);
  if (!g.ok) return g;
  const v = await db.documentVersion.findFirst({ where: { id: versionId, caseId: g.caseId, ...SENT_TO_DEBTOR }, select: { id: true, docType: true, version: true, objectKey: true } });
  if (!v) return { ok: false, code: "NOT_FOUND" };
  const file = await storage.get(v.objectKey);
  await db.auditLog.create({ data: debtorAudit("debtor.document_read", "DocumentVersion", v.id, g.caseId, environment) });
  return { ok: true, ...file, fileName: `${v.docType}-v${v.version}.${v.objectKey.slice(v.objectKey.lastIndexOf(".") + 1)}` };
}

// ---------- the owner's card ----------

// What the debtor sent from the portal and the payee account shown to them, for the case card; anyone who may read the case.
export async function debtorActivity(
  userId: string | null,
  caseId: string,
): Promise<
  | { ok: true; value: { payeeIban: string | null; notices: { id: string; amount: string; currency: string; createdAt: Date }[]; requests: { id: string; kind: "INSTALMENTS" | "DISPUTE"; instalments: number | null; message: string; createdAt: Date }[] } }
  | GuardFailure
> {
  const allowed = await guard(userId, "case.read", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const [c, notices, requests] = await Promise.all([
    db.case.findUniqueOrThrow({ where: { id: caseId }, select: { payeeIban: true } }),
    db.paymentNotice.findMany({ where: { caseId }, orderBy: { createdAt: "desc" }, select: { id: true, amount: true, currency: true, createdAt: true } }),
    db.debtorRequest.findMany({ where: { caseId }, orderBy: { createdAt: "desc" }, select: { id: true, kind: true, instalments: true, message: true, createdAt: true } }),
  ]);
  return { ok: true, value: { payeeIban: c.payeeIban, notices: notices.map((n) => ({ ...n, amount: n.amount.toString() })), requests } };
}

// The account the debtor pays to (shown with VS and QR Platba). Owner or mandated agency, like the
// other payment settings on the Platby tab.
export async function setPayeeIban(
  userId: string | null,
  caseId: string,
  iban: string,
  environment: AppEnvironment,
): Promise<{ ok: true } | GuardFailure | { ok: false; code: "INVALID" }> {
  const allowed = await guard(userId, "payment.record", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  if (!isIban(iban)) return { ok: false, code: "INVALID" };
  const payeeIban = iban.replace(/\s+/g, "").toUpperCase();
  return withAudit(async (tx) => {
    await tx.case.update({ where: { id: caseId }, data: { payeeIban } });
    return {
      result: { ok: true as const },
      audit: { actorId: allowed.actor.userId, action: "case.payee_iban", entityType: "Case", entityId: caseId, environment, ...allowed.acting },
    };
  });
}

// ---------- onSettlementSigned (legacy settlement documents signed at /sign) ----------

export async function onSettlementSigned(caseId: string, documentId: string): Promise<void> {
  const kase = await db.case.findUniqueOrThrow({
    where: { id: caseId },
    include: { award: { include: { agency: true } } },
  });

  await db.caseEvent.create({ data: { caseId, type: "settlement_signed", payload: { documentId } } });

  await audit({
    action: "debtor.settlement_signed",
    entityType: "GeneratedDocument",
    entityId: documentId,
    metadata: { caseId },
  });

  if (kase.award) {
    await notifyOrgUsers(kase.award.agency.organizationId, "settlement.signed", {
      caseId,
      reference: kase.reference,
    });
  }
  await notifyOrgUsers(kase.ownerOrgId, "settlement.signed", {
    caseId,
    reference: kase.reference,
  });
}

