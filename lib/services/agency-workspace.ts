import type { CaseOrigin, CaseStatus, Prisma } from "@prisma/client";
import { db } from "@/lib/db";

// Which case the agency workspace (/agency/cases/[id]) opens for an agency firm: one its firm holds an
// unrevoked AGENCY_MANDATE right on (C03; legacy admin awards got that right too). The page, the
// collection flow and the QR resolver all read the rule from here; Award is never asked.
export function agencyWorkspaceCaseWhere(agencyOrgId: string, caseId: string): Prisma.CaseWhereInput {
  return { id: caseId, deletedAt: null, rights: { some: { orgId: agencyOrgId, kind: "AGENCY_MANDATE", revokedAt: null } } };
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
