import { db } from "@/lib/db";
import { can, type Action, type Actor } from "@/lib/domain/policy";

export type GuardTarget = { kind: "case"; caseId: string } | { kind: "org"; orgId: string };

export type GuardFailure = { ok: false; code: "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" };

// Every panel action and route asks here. Nothing comes from the session except the user id:
// memberships, case assignments and the case's owner are read from the database on every call,
// so a removed member or assignment is refused on the very next request.
// Identity, representation, rights and grants join the actor when their tables exist (A05, A06, A07, A13).
export async function guard(
  userId: string | null,
  action: Action,
  target: GuardTarget,
): Promise<{ ok: true; actor: Actor } | GuardFailure> {
  if (!userId) return { ok: false, code: "UNAUTHENTICATED" };

  const [memberships, assignments, kase] = await Promise.all([
    db.membership.findMany({ where: { userId, user: { deletedAt: null } }, select: { organizationId: true, role: true } }),
    db.caseAssignment.findMany({ where: { userId }, select: { caseId: true } }),
    target.kind === "case"
      ? db.case.findFirst({ where: { id: target.caseId, deletedAt: null }, select: { creditorOrgId: true } })
      : null,
  ]);

  if (target.kind === "case" && !kase) return { ok: false, code: "NOT_FOUND" };
  const actor: Actor = {
    userId,
    memberships: memberships.map((m) => ({ orgId: m.organizationId, role: m.role })),
    assignedCaseIds: assignments.map((a) => a.caseId),
  };
  const resource =
    target.kind === "case"
      ? { kind: "case" as const, caseId: target.caseId, ownerOrgId: kase!.creditorOrgId }
      : target;

  const decision = can(actor, action, resource);
  return decision.ok ? { ok: true, actor } : decision;
}
