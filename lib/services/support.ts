import { db } from "@/lib/db";

// Support decisions (representation checks, suspensions) are taken only by a live SUPPORT or ADMIN
// account, re-read from the database on every call.
export async function isSupport(userId: string): Promise<boolean> {
  return (await db.user.count({ where: { id: userId, deletedAt: null, role: { in: ["SUPPORT", "ADMIN"] } } })) > 0;
}
