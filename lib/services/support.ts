import { db } from "@/lib/db";

// Support decisions (representation checks, suspensions) are taken only by a live SUPPORT or ADMIN
// account with a confirmed second factor (E03), re-read from the database on every call.
export async function isSupport(userId: string): Promise<boolean> {
  return (await db.user.count({ where: { id: userId, deletedAt: null, deactivatedAt: null, role: { in: ["SUPPORT", "ADMIN"] }, mfaEnabled: true } })) > 0;
}
