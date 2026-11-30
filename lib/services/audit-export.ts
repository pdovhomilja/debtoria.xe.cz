import type { AppEnvironment, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { withAudit } from "@/lib/audit";
import { sha256hex } from "@/lib/ids";
import { isSupport } from "@/lib/services/support";

// Audit export for an authorised controller (A20, T36). One flat row shape for CSV and JSON:
// `chain` rows walk case → claim items → documents → offers → grants → deals → versions → approvals → fee charges
// → handover → rights, each pointing at its parent; `audit` rows are every AuditLog row about an ID
// of that chain. IDs and hashes only: free text (reasons, metadata) leaves as sha256.
export type AuditExportRow = {
  section: "chain" | "audit";
  stage: string; // chain stage, or the audit action
  entityType: string;
  entityId: string;
  parentId: string | null;
  at: string;
  actorId: string | null;
  orgId: string | null;
  identityVerificationId: string | null;
  representationId: string | null;
  dealVersionId: string | null;
  hash: string | null; // document sha256, terms hash, or sha256 of the audit row's metadata
  reasonSha256: string | null;
  environment: string | null;
};

export const AUDIT_EXPORT_COLUMNS: (keyof AuditExportRow)[] = [
  "section", "stage", "entityType", "entityId", "parentId", "at", "actorId", "orgId",
  "identityVerificationId", "representationId", "dealVersionId", "hash", "reasonSha256", "environment",
];

type Link = Omit<Partial<AuditExportRow>, "at"> & Pick<AuditExportRow, "stage" | "entityType" | "entityId"> & { at: Date };

const row = (l: Link): AuditExportRow => ({
  section: "chain", parentId: null, actorId: null, orgId: null, identityVerificationId: null, representationId: null,
  dealVersionId: null, hash: null, reasonSha256: null, environment: null, ...l, at: l.at.toISOString(),
});

async function chain(tx: Prisma.TransactionClient, kase: { id: string; ownerOrgId: string; createdAt: Date }): Promise<AuditExportRow[]> {
  const caseId = kase.id;
  const items = await tx.claimItem.findMany({ where: { caseId }, orderBy: { createdAt: "asc" } });
  const docs = await tx.documentVersion.findMany({ where: { caseId }, orderBy: { createdAt: "asc" } });
  const offers = await tx.offer.findMany({ where: { caseId }, orderBy: { createdAt: "asc" } });
  const offerIds = offers.map((o) => o.id);
  const channels = await tx.channel.findMany({ where: { offerId: { in: offerIds } }, orderBy: { createdAt: "asc" } });
  const grants = await tx.accessGrant.findMany({ where: { offerId: { in: offerIds } }, orderBy: { createdAt: "asc" } });
  const deals = await tx.deal.findMany({ where: { offerId: { in: offerIds } }, orderBy: { createdAt: "asc" } });
  const dealIds = deals.map((d) => d.id);
  const versions = await tx.dealVersion.findMany({ where: { dealId: { in: dealIds } }, orderBy: [{ createdAt: "asc" }, { n: "asc" }] });
  const approvals = await tx.approval.findMany({ where: { dealVersionId: { in: versions.map((v) => v.id) } }, orderBy: { at: "asc" } });
  const fees = await tx.feeCharge.findMany({ where: { dealId: { in: dealIds } }, orderBy: { createdAt: "asc" } });
  const handovers = await tx.handover.findMany({ where: { dealId: { in: dealIds } }, orderBy: { createdAt: "asc" } });
  const rights = await tx.caseRight.findMany({ where: { caseId }, orderBy: { grantedAt: "asc" } });
  return [
    row({ stage: "CASE", entityType: "Case", entityId: caseId, orgId: kase.ownerOrgId, at: kase.createdAt }),
    ...items.map((i) => row({ stage: "CLAIM_ITEM", entityType: "ClaimItem", entityId: i.id, parentId: caseId, actorId: i.confirmedById, orgId: i.ownerOrgId, at: i.createdAt })),
    ...docs.map((d) => row({ stage: "DOCUMENT", entityType: "DocumentVersion", entityId: d.id, parentId: caseId, actorId: d.authorUserId, hash: d.sha256, at: d.createdAt })),
    ...offers.map((o) => row({ stage: "OFFER", entityType: "Offer", entityId: o.id, parentId: caseId, actorId: o.publishedById, at: o.createdAt })),
    ...channels.map((c) => row({ stage: "CHANNEL", entityType: "Channel", entityId: c.id, parentId: c.offerId, orgId: c.counterpartyOrgId, at: c.createdAt })),
    ...grants.map((g) => row({ stage: "GRANT", entityType: "AccessGrant", entityId: g.id, parentId: g.offerId, actorId: g.ownerApprovedById, orgId: g.granteeOrgId, at: g.createdAt })),
    ...deals.map((d) => row({ stage: "DEAL", entityType: "Deal", entityId: d.id, parentId: d.offerId, orgId: d.counterpartyOrgId, dealVersionId: d.agreedVersionId, at: d.createdAt })),
    ...versions.map((v) => row({ stage: "VERSION", entityType: "DealVersion", entityId: v.id, parentId: v.dealId, actorId: v.createdById, dealVersionId: v.id, hash: v.termsHash, at: v.createdAt })),
    ...approvals.map((a) =>
      row({
        stage: "APPROVAL", entityType: "Approval", entityId: a.id, parentId: a.dealVersionId, actorId: a.userId, orgId: a.orgId,
        identityVerificationId: a.identityVerificationId, representationId: a.representationId, dealVersionId: a.dealVersionId, at: a.at,
      }),
    ),
    ...fees.map((c) => row({ stage: "FEE_CHARGE", entityType: "FeeCharge", entityId: c.id, parentId: c.dealId, orgId: c.payerOrgId, at: c.createdAt })),
    ...handovers.map((h) => row({ stage: "HANDOVER", entityType: "Handover", entityId: h.id, parentId: h.dealId, at: h.createdAt })),
    ...rights.map((r) => row({ stage: "RIGHT", entityType: "CaseRight", entityId: r.id, parentId: r.sourceDealId ?? caseId, orgId: r.orgId, at: r.grantedAt })),
  ];
}

async function auditRows(tx: Prisma.TransactionClient, chainRows: AuditExportRow[]): Promise<AuditExportRow[]> {
  const ids = chainRows.map((c) => c.entityId);
  const versionIds = chainRows.filter((c) => c.stage === "VERSION").map((c) => c.entityId);
  const logs = await tx.auditLog.findMany({
    where: { OR: [{ entityId: { in: ids } }, { dealVersionId: { in: versionIds } }] },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return logs.map((l) =>
    row({
      section: "audit", stage: l.action, entityType: l.entityType, entityId: l.id, parentId: l.entityId, actorId: l.actorId,
      orgId: l.actingForOrgId, identityVerificationId: l.identityVerificationId, representationId: l.representationId,
      dealVersionId: l.dealVersionId, hash: l.metadata == null ? null : sha256hex(JSON.stringify(l.metadata)),
      reasonSha256: l.reason ? sha256hex(l.reason) : null, environment: l.environment, at: l.createdAt,
    }),
  );
}

// Support only, with a reason; the export is audited (and an ExportLog row written) in its own transaction.
export async function exportCaseAudit(
  userId: string,
  caseId: string,
  reason: string,
  environment: AppEnvironment,
): Promise<{ ok: true; rows: AuditExportRow[] } | { ok: false; code: "FORBIDDEN" | "REASON_REQUIRED" | "NOT_FOUND" }> {
  if (!(await isSupport(userId))) return { ok: false, code: "FORBIDDEN" };
  const why = reason.trim();
  if (!why) return { ok: false, code: "REASON_REQUIRED" };
  const kase = await db.case.findUnique({ where: { id: caseId }, select: { id: true, ownerOrgId: true, createdAt: true } });
  if (!kase) return { ok: false, code: "NOT_FOUND" };
  return withAudit(async (tx) => {
    const chainRows = await chain(tx, kase);
    const rows = [...chainRows, ...(await auditRows(tx, chainRows))];
    await tx.exportLog.create({ data: { userId, orgId: kase.ownerOrgId, kind: "AUDIT_EXPORT" } });
    return {
      result: { ok: true as const, rows },
      audit: { actorId: userId, action: "audit.export", entityType: "Case", entityId: caseId, reason: why, metadata: { rows: rows.length }, environment },
    };
  });
}

const cell = (v: string | null) => (v == null ? "" : /[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export function auditExportCsv(rows: AuditExportRow[]): string {
  return [AUDIT_EXPORT_COLUMNS.join(","), ...rows.map((r) => AUDIT_EXPORT_COLUMNS.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}
