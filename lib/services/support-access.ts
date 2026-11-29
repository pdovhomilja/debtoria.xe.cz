import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";

// Break-glass (spec §7, A08): support reads a case's files only through a SupportAccess row with a
// reason, until it expires, while the account is still a live SUPPORT or ADMIN.
const live = (supportUserId: string): Prisma.SupportAccessWhereInput => ({
  supportUserId,
  expiresAt: { gt: new Date() },
  supportUser: { deletedAt: null, role: { in: ["SUPPORT", "ADMIN"] } },
});

export async function liveSupportCaseIds(supportUserId: string): Promise<string[]> {
  const rows = await db.supportAccess.findMany({ where: live(supportUserId), select: { caseId: true } });
  return rows.map((r) => r.caseId);
}

export function activeSupportAccess(supportUserId: string, caseId: string) {
  return db.supportAccess.findFirst({
    where: { ...live(supportUserId), caseId },
    orderBy: { expiresAt: "desc" },
    select: { id: true, reason: true },
  });
}
