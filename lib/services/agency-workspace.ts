import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";

// Which case the agency workspace (/agency/cases/[id]) opens for an agency: today the one awarded
// to it (C03 moves this to CaseRight). The page and the QR resolver both read the rule from here.
export function agencyWorkspaceCaseWhere(agencyId: string, caseId: string): Prisma.CaseWhereInput {
  return { id: caseId, award: { agencyId } };
}

// Whether that page lets this user in: requireAgency() (AGENCY_MEMBER, the session's membership,
// agency approved) plus the case rule above.
export async function agencyWorkspaceAdmits(userId: string, caseId: string): Promise<boolean> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { role: true } });
  if (user?.role !== "AGENCY_MEMBER") return false;
  const membership = await db.membership.findFirst({
    where: { userId },
    select: { organization: { select: { agency: { select: { id: true, status: true } } } } },
  });
  const agency = membership?.organization.agency;
  if (!agency || agency.status !== "approved") return false;
  return (await db.case.count({ where: agencyWorkspaceCaseWhere(agency.id, caseId) })) > 0;
}
