import type { AppEnvironment } from "@prisma/client";
import { db } from "@/lib/db";
import { withAudit } from "@/lib/audit";
import { can, type Action, type Actor } from "@/lib/domain/policy";
import { identityStatus } from "@/lib/services/identity";

export type GuardTarget = { kind: "case"; caseId: string } | { kind: "org"; orgId: string };

export type GuardFailure = { ok: false; code: "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" | "IDENTITY_REQUIRED" };

// Every panel action and route asks here. Nothing comes from the session except the user id:
// memberships, case assignments, the person's identity status and the case's owner are read from the
// database on every call, so a removed member, assignment or suspended identity is refused on the very
// next request. Representation, rights and grants join the actor when their tables exist (A06, A07, A13).
export async function guard(
  userId: string | null,
  action: Action,
  target: GuardTarget,
): Promise<{ ok: true; actor: Actor } | GuardFailure> {
  if (!userId) return { ok: false, code: "UNAUTHENTICATED" };

  const [memberships, assignments, identity, kase] = await Promise.all([
    db.membership.findMany({ where: { userId, user: { deletedAt: null } }, select: { organizationId: true, role: true } }),
    db.caseAssignment.findMany({ where: { userId }, select: { caseId: true } }),
    identityStatus(userId),
    target.kind === "case"
      ? db.case.findFirst({ where: { id: target.caseId, deletedAt: null }, select: { creditorOrgId: true } })
      : null,
  ]);

  if (target.kind === "case" && !kase) return { ok: false, code: "NOT_FOUND" };
  const actor: Actor = {
    userId,
    memberships: memberships.map((m) => ({ orgId: m.organizationId, role: m.role })),
    assignedCaseIds: assignments.map((a) => a.caseId),
    identity: identity.status,
  };
  const resource =
    target.kind === "case"
      ? { kind: "case" as const, caseId: target.caseId, ownerOrgId: kase!.creditorOrgId }
      : target;

  const decision = can(actor, action, resource);
  return decision.ok ? { ok: true, actor } : decision;
}

// For the actions that need a verified person (offers, approvals, orders): a refusal for a missing
// identity is recorded with its reason, so support can see who tried to bind a firm unverified.
export async function guardAudited(
  userId: string | null,
  action: Action,
  target: GuardTarget,
  environment: AppEnvironment,
): ReturnType<typeof guard> {
  const allowed = await guard(userId, action, target);
  if (!allowed.ok && allowed.code === "IDENTITY_REQUIRED") {
    await withAudit(async () => ({
      result: undefined,
      audit: {
        actorId: userId ?? undefined,
        action: `${action}.refused`,
        entityType: target.kind === "case" ? "Case" : "Organization",
        entityId: target.kind === "case" ? target.caseId : target.orgId,
        reason: allowed.code,
        environment,
      },
    }));
  }
  return allowed;
}
