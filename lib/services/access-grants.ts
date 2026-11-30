import { randomUUID } from "node:crypto";
import type { AppEnvironment, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { withAudit } from "@/lib/audit";
import { ConfigMissing, ConfigNotApproved, getConfig } from "@/lib/config";
import { sha256hex } from "@/lib/ids";
import { guard, guardAudited, type GuardFailure } from "@/lib/services/guard";
import { issueDocumentLink } from "@/lib/services/document-links";
import { providers } from "@/lib/providers";
import { storage } from "@/lib/providers/storage";
import { escapeHtml } from "@/lib/templates/escape";
import { formatDate, formatMoney, renderLayout } from "@/lib/templates/layout";
import {
  ASSESSMENT_SHEET_TYPE,
  ASSESSMENT_TERMS,
  DEBTOR_FIELDS,
  assessmentDebtor,
  grantStatus,
  inForceWhere,
  latestValidUntil,
  type AssessmentDebtor,
  type GrantStatus,
} from "@/lib/domain/visibility";

// U1 assessment grant (spec §6, §7, A13). The counterparty asks in the channel (structured
// REQUEST_ASSESSMENT); the owner's acting person grants a scope (SHARED_REDACTED versions of the case,
// debtor fields, purpose, an end no later than Config.d3.u1MaxDays); the grantee's acting person accepts
// the versioned terms. In force only while both signed, not revoked, not expired, and the reader is a
// verified member of the grantee firm, checked on every read here and in guard() for /api/doc.
// Nothing here is chargeable.

const NOT_FOUND = { ok: false, code: "NOT_FOUND" } as const;

async function channelOf(channelId: string) {
  return db.channel.findUniqueOrThrow({
    where: { id: channelId },
    select: { offerId: true, counterpartyOrgId: true, offer: { select: { caseId: true, case: { select: { ownerOrgId: true } } } } },
  });
}

// "Výpis pro posouzení" (spec §11): the claim and the granted debtor fields only, nothing else of the
// case. A new SHARED_REDACTED version per grant, with its own QR link.
async function writeSheet(
  tx: Prisma.TransactionClient,
  caseId: string,
  authorUserId: string,
  fields: string[],
): Promise<string> {
  const c = await tx.case.findUniqueOrThrow({
    where: { id: caseId },
    select: { amount: true, currency: true, dueDate: true, debtor: { select: { type: true, countryCode: true, name: true, vatId: true, address: true } } },
  });
  const d = assessmentDebtor(c.debtor, fields);
  const rows: [string, string][] = [
    ["Částka", formatMoney(c.amount.toString(), c.currency, "CS")],
    ["Splatnost", c.dueDate ? formatDate(c.dueDate, "CS") : "–"],
    ["Dlužník", d.type === "COMPANY" ? "právnická osoba" : "fyzická osoba"],
    ["Země", d.countryCode],
    ...(d.name !== undefined ? [["Název / jméno", d.name] as [string, string]] : []),
    ...(d.vatId !== undefined ? [["IČ", d.vatId ?? "–"] as [string, string]] : []),
    ...(d.address !== undefined ? [["Adresa", d.address ? Object.values(d.address as object).join(", ") : "–"] as [string, string]] : []),
  ];
  const title = "Výpis pro posouzení";
  const body = `<h1>${title}</h1><table>${rows.map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join("")}</table>`;
  const html = renderLayout(title, body, "CS").replace("{{DOCUMENT_ID}}", "").replace("{{GENERATED_AT}}", new Date().toISOString());
  const { content, contentType, ext } = await providers(c.debtor.countryCode).renderer.render(html);
  const objectKey = `case/${caseId}/versions/${randomUUID()}.${ext}`;
  await storage.put(objectKey, content, contentType);
  const last = await tx.documentVersion.findFirst({ where: { caseId, docType: ASSESSMENT_SHEET_TYPE }, orderBy: { version: "desc" }, select: { version: true } });
  const v = await tx.documentVersion.create({
    data: {
      caseId,
      docType: ASSESSMENT_SHEET_TYPE,
      version: (last?.version ?? 0) + 1,
      authorUserId,
      authorRole: "OWNER",
      purpose: "ASSESSMENT",
      visibility: "SHARED_REDACTED",
      origin: "GENERATED",
      templateId: "ts:assessment-sheet@1",
      inputsSnapshot: { fields },
      objectKey,
      sha256: sha256hex(content),
    },
    select: { id: true },
  });
  await issueDocumentLink(tx, v.id);
  return v.id;
}

// What an owner may put into a grant: current SHARED_REDACTED versions of the case. Not an earlier
// assessment sheet: it carries the debtor fields of its own grant.
const grantableWhere = (caseId: string) =>
  ({ caseId, visibility: "SHARED_REDACTED", supersededAt: null, docType: { not: ASSESSMENT_SHEET_TYPE } }) satisfies Prisma.DocumentVersionWhereInput;

export async function grantableDocuments(userId: string | null, orgId: string, channelId: string) {
  const allowed = await guard(userId, "assessment.grant", { kind: "channel", channelId, orgId });
  if (!allowed.ok) return [];
  const ch = await channelOf(channelId);
  if (ch.offer.case.ownerOrgId !== orgId) return [];
  return db.documentVersion.findMany({ where: grantableWhere(ch.offer.caseId), select: { id: true, docType: true, version: true }, orderBy: { createdAt: "asc" } });
}

// Config.d3.u1MaxDays, or null when the environment has no usable D3 row (production fails closed).
export async function assessmentMaxDays(environment: AppEnvironment): Promise<number | null> {
  try {
    return (await getConfig("d3", environment)).u1MaxDays;
  } catch (e) {
    if (e instanceof ConfigMissing || e instanceof ConfigNotApproved) return null;
    throw e;
  }
}

export type GrantInput = { purpose: string; docVersionIds: string[]; debtorFields: string[]; validUntil: Date };

export async function grantAssessment(
  userId: string | null,
  orgId: string,
  channelId: string,
  input: GrantInput,
  environment: AppEnvironment,
): Promise<
  GuardFailure | { ok: false; code: "INVALID_SCOPE" | "DOCUMENT_NOT_SHAREABLE" | "VALIDITY_TOO_LONG" | "CONFIG_NOT_APPROVED" } | { ok: true; grantId: string }
> {
  const allowed = await guardAudited(userId, "assessment.grant", { kind: "channel", channelId, orgId }, environment);
  if (!allowed.ok) return allowed;
  const ch = await channelOf(channelId);
  if (ch.offer.case.ownerOrgId !== orgId) return { ok: false, code: "FORBIDDEN" };

  const purpose = input.purpose.trim();
  const fields = [...new Set(input.debtorFields)];
  const docIds = [...new Set(input.docVersionIds)];
  if (!purpose || purpose.length > 500 || fields.some((x) => !(DEBTOR_FIELDS as readonly string[]).includes(x))) return { ok: false, code: "INVALID_SCOPE" };
  const now = new Date();
  const u1MaxDays = await assessmentMaxDays(environment);
  if (u1MaxDays === null) return { ok: false, code: "CONFIG_NOT_APPROVED" };
  if (!(input.validUntil > now)) return { ok: false, code: "INVALID_SCOPE" };
  if (input.validUntil > latestValidUntil(now, u1MaxDays)) return { ok: false, code: "VALIDITY_TOO_LONG" };
  const shareable = await db.documentVersion.count({ where: { id: { in: docIds }, ...grantableWhere(ch.offer.caseId) } });
  if (shareable !== docIds.length) return { ok: false, code: "DOCUMENT_NOT_SHAREABLE" };

  const grantId = await withAudit(async (tx) => {
    const sheetId = await writeSheet(tx, ch.offer.caseId, userId!, fields);
    const scopeDocVersionIds = [...docIds, sheetId];
    const g = await tx.accessGrant.create({
      data: {
        offerId: ch.offerId,
        granteeOrgId: ch.counterpartyOrgId,
        purpose,
        scopeDocVersionIds,
        scopeFields: fields,
        validUntil: input.validUntil,
        ownerApprovedById: userId!,
        ownerApprovedAt: now,
        termsVersion: ASSESSMENT_TERMS.version,
      },
      select: { id: true },
    });
    return {
      result: g.id,
      audit: {
        actorId: userId!,
        action: "assessment.granted",
        entityType: "AccessGrant",
        entityId: g.id,
        metadata: { channelId, granteeOrgId: ch.counterpartyOrgId, scopeDocVersionIds, scopeFields: fields, validUntil: input.validUntil.toISOString(), termsVersion: ASSESSMENT_TERMS.version },
        environment,
        ...allowed.acting,
      },
    };
  });
  return { ok: true, grantId };
}

// The grantee's acting person accepts the terms version it was shown. Once only, before the end.
export async function acceptAssessment(
  userId: string | null,
  orgId: string,
  grantId: string,
  termsVersion: string,
  environment: AppEnvironment,
): Promise<GuardFailure | { ok: false; code: "TERMS_OUTDATED" | "NOT_OPEN" } | { ok: true }> {
  const g = await db.accessGrant.findUnique({ where: { id: grantId }, select: { granteeOrgId: true, termsVersion: true, ownerApprovedAt: true, granteeAcceptedAt: true, validUntil: true, revokedAt: true } });
  if (!g || g.granteeOrgId !== orgId) return userId ? NOT_FOUND : { ok: false, code: "UNAUTHENTICATED" };
  const allowed = await guardAudited(userId, "assessment.accept", { kind: "org", orgId }, environment);
  if (!allowed.ok) return allowed;
  if (termsVersion !== ASSESSMENT_TERMS.version || g.termsVersion !== ASSESSMENT_TERMS.version) return { ok: false, code: "TERMS_OUTDATED" };
  const now = new Date();
  if (grantStatus(g, now) !== "AWAITING_GRANTEE") return { ok: false, code: "NOT_OPEN" };
  return withAudit(async (tx) => {
    const { count } = await tx.accessGrant.updateMany({
      where: { id: grantId, granteeAcceptedAt: null, revokedAt: null, validUntil: { gt: now } },
      data: { granteeAcceptedById: userId!, granteeAcceptedAt: now },
    });
    if (count !== 1) throw new Error("NOT_OPEN"); // a concurrent accept or revoke won; roll back the audit row
    return {
      result: { ok: true as const },
      audit: { actorId: userId!, action: "assessment.accepted", entityType: "AccessGrant", entityId: grantId, metadata: { termsVersion }, environment, ...allowed.acting },
    };
  }).catch((e: unknown) => {
    if (e instanceof Error && e.message === "NOT_OPEN") return { ok: false as const, code: "NOT_OPEN" as const };
    throw e;
  });
}

// Immediate: the next read of the grantee is refused.
export async function revokeAssessment(
  userId: string | null,
  orgId: string,
  grantId: string,
  reason: string,
  environment: AppEnvironment,
): Promise<GuardFailure | { ok: false; code: "ALREADY_REVOKED" } | { ok: true }> {
  const g = await db.accessGrant.findUnique({ where: { id: grantId }, select: { offer: { select: { channels: { select: { id: true, counterpartyOrgId: true } } } }, granteeOrgId: true } });
  const channelId = g?.offer.channels.find((c) => c.counterpartyOrgId === g.granteeOrgId)?.id;
  if (!g || !channelId) return userId ? NOT_FOUND : { ok: false, code: "UNAUTHENTICATED" };
  const allowed = await guardAudited(userId, "assessment.grant", { kind: "channel", channelId, orgId }, environment);
  if (!allowed.ok) return allowed;
  if ((await channelOf(channelId)).offer.case.ownerOrgId !== orgId) return { ok: false, code: "FORBIDDEN" };
  const why = reason.trim() || null;
  return withAudit(async (tx) => {
    const { count } = await tx.accessGrant.updateMany({ where: { id: grantId, revokedAt: null }, data: { revokedAt: new Date(), revokedReason: why } });
    return {
      result: count === 1 ? { ok: true as const } : { ok: false as const, code: "ALREADY_REVOKED" as const },
      audit: { actorId: userId!, action: count === 1 ? "assessment.revoked" : "assessment.revoke.noop", entityType: "AccessGrant", entityId: grantId, reason: why ?? undefined, environment, ...allowed.acting },
    };
  });
}

export type GrantView = {
  id: string;
  status: GrantStatus;
  purpose: string;
  validUntil: Date;
  scopeFields: string[];
  documentCount: number;
  termsVersion: string;
};

export type InForceView = {
  grantId: string;
  validUntil: Date;
  purpose: string;
  debtor: AssessmentDebtor;
  documents: { id: string; docType: string; version: number }[];
};

// The channel's U1 view. Both sides see the grants of the pair (status, scope by field name and
// document count). Only a verified member of the grantee firm, under a grant in force, gets the
// debtor fields and documents in scope; anyone else gets inForce: null.
export async function readAssessment(
  userId: string | null,
  orgId: string,
  channelId: string,
): Promise<GuardFailure | { ok: true; side: "OWNER" | "COUNTERPARTY"; grants: GrantView[]; inForce: InForceView | null }> {
  const allowed = await guard(userId, "channel.message", { kind: "channel", channelId, orgId });
  if (!allowed.ok) return allowed;
  const ch = await channelOf(channelId);
  const side = orgId === ch.counterpartyOrgId ? "COUNTERPARTY" : "OWNER";
  const now = new Date();
  const rows = await db.accessGrant.findMany({ where: { offerId: ch.offerId, granteeOrgId: ch.counterpartyOrgId }, orderBy: { createdAt: "desc" } });
  const grants = rows.map((g) => ({
    id: g.id,
    status: grantStatus(g, now),
    purpose: g.purpose,
    validUntil: g.validUntil,
    scopeFields: g.scopeFields,
    documentCount: g.scopeDocVersionIds.length,
    termsVersion: g.termsVersion,
  }));
  if (side !== "COUNTERPARTY" || allowed.actor.identity !== "VERIFIED") return { ok: true, side, grants, inForce: null };

  const g = await db.accessGrant.findFirst({ where: { ...inForceWhere(now), offerId: ch.offerId, granteeOrgId: orgId }, orderBy: { createdAt: "desc" } });
  if (!g) return { ok: true, side, grants, inForce: null };
  const [debtor, documents] = await Promise.all([
    db.debtor.findFirstOrThrow({ where: { cases: { some: { id: ch.offer.caseId } } }, select: { type: true, countryCode: true, name: true, vatId: true, address: true } }),
    db.documentVersion.findMany({
      where: { id: { in: g.scopeDocVersionIds }, caseId: ch.offer.caseId, visibility: "SHARED_REDACTED" },
      select: { id: true, docType: true, version: true },
      orderBy: { createdAt: "asc" },
    }),
  ]);
  return {
    ok: true,
    side,
    grants,
    inForce: { grantId: g.id, validUntil: g.validUntil, purpose: g.purpose, debtor: assessmentDebtor(debtor, g.scopeFields), documents },
  };
}
