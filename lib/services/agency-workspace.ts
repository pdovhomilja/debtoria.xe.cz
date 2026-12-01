import type { CaseOrigin, CaseStatus, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import type { DealTerms } from "@/lib/domain/deal-terms";

const mandateRight = (orgId: string) => ({ orgId, kind: "AGENCY_MANDATE" as const, revokedAt: null });

// Which case the agency workspace (/agency/cases/[id]) opens for an agency firm: one its firm holds an
// unrevoked AGENCY_MANDATE right on (C03; legacy admin awards got that right too). The page, the
// collection flow and the QR resolver all read the rule from here; Award is never asked.
export function agencyWorkspaceCaseWhere(agencyOrgId: string, caseId: string): Prisma.CaseWhereInput {
  return { id: caseId, deletedAt: null, rights: { some: mandateRight(agencyOrgId) } };
}

// The collection status the agency works with: legacy cases keep the old Case.status, new cases carry
// it in collectionStatus, set to AWARDED by the handover (spec §6).
export function collectionState(c: { origin: CaseOrigin; status: CaseStatus; collectionStatus: CaseStatus | null }): CaseStatus | null {
  return c.origin === "LEGACY" ? c.status : c.collectionStatus;
}

// Whether that page lets this user in: requireAgency() (AGENCY_MEMBER, the session's membership,
// agency approved) plus the case rule above.
export async function agencyWorkspaceAdmits(userId: string, caseId: string): Promise<boolean> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { role: true } });
  if (user?.role !== "AGENCY_MEMBER") return false;
  const membership = await db.membership.findFirst({
    where: { userId },
    select: { organizationId: true, organization: { select: { agency: { select: { status: true } } } } },
  });
  const agency = membership?.organization.agency;
  if (!agency || agency.status !== "approved") return false;
  return (await db.case.count({ where: agencyWorkspaceCaseWhere(membership.organizationId, caseId) })) > 0;
}

// The agency's case list (/agency/cases and the dashboard): the cases its firm holds a mandate on. The
// right exists only once the handover is done (U3), and from then on the agency sees the debtor (U05).
export async function agencyMandatedCases(agencyOrgId: string) {
  const cases = await db.case.findMany({
    where: { deletedAt: null, rights: { some: mandateRight(agencyOrgId) } },
    include: { debtor: { select: { name: true } }, payments: { select: { amount: true, status: true } }, rights: { where: mandateRight(agencyOrgId), select: { grantedAt: true } } },
    orderBy: { updatedAt: "desc" },
  });
  return cases.map((c) => ({
    id: c.id,
    reference: c.reference,
    amount: c.amount,
    currency: c.currency,
    payments: c.payments,
    status: collectionState(c) ?? c.status,
    grantedAt: c.rights[0]?.grantedAt ?? null,
    debtorName: c.debtor.name,
    legacy: c.origin === "LEGACY",
  }));
}

type Creditor = { legalName: string; registryId: string | null; vatId: string | null; countryCode: string };

// What the deal behind the agency's mandate gave it (C03): the agreed terms, exactly the handover
// package's document versions and, after U3, the creditor's legal identity (U05; contacts never).
// Empty for legacy (admin-awarded) cases, whose right has no deal.
export async function agencyMandate(agencyOrgId: string, caseId: string): Promise<{ terms: DealTerms | null; packageDocs: { id: string; docType: string; version: number }[]; creditor: Creditor | null }> {
  const right = await db.caseRight.findFirst({ where: { caseId, ...mandateRight(agencyOrgId), sourceDealId: { not: null } }, select: { sourceDealId: true } });
  const dealId = right?.sourceDealId;
  if (!dealId) return { terms: null, packageDocs: [], creditor: null };
  const [deal, pkg, kase] = await Promise.all([
    db.deal.findUnique({ where: { id: dealId }, select: { agreedVersionId: true } }),
    db.handoverPackage.findUnique({ where: { dealId }, select: { docVersionIds: true } }),
    db.case.findUnique({ where: { id: caseId }, select: { ownerOrg: { select: { legalName: true, registryId: true, vatId: true, countryCode: true } } } }),
  ]);
  const version = deal?.agreedVersionId ? await db.dealVersion.findUnique({ where: { id: deal.agreedVersionId }, select: { terms: true } }) : null;
  const packageDocs = pkg
    ? await db.documentVersion.findMany({ where: { id: { in: pkg.docVersionIds }, caseId }, select: { id: true, docType: true, version: true }, orderBy: { createdAt: "asc" } })
    : [];
  return { terms: (version?.terms as DealTerms | undefined) ?? null, packageDocs, creditor: kase?.ownerOrg ?? null };
}
