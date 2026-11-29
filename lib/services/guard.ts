import type { AppEnvironment } from "@prisma/client";
import { db } from "@/lib/db";
import { withAudit } from "@/lib/audit";
import { can, type Action, type Actor, type Decision } from "@/lib/domain/policy";
import { identityStatus } from "@/lib/services/identity";

export type GuardTarget = { kind: "case"; caseId: string } | { kind: "org"; orgId: string };

export type GuardFailure = {
  ok: false;
  code: "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" | "IDENTITY_REQUIRED" | "REPRESENTATION_REQUIRED";
};

// Audit fields of an action: who acted (identity row) and for whom (firm and representation row).
export type Acting = { actingForOrgId: string; identityVerificationId?: string; representationId?: string };

type Decided = { decision: Decision | GuardFailure; actor?: Actor; acting?: Acting };

async function decide(userId: string | null, action: Action, target: GuardTarget): Promise<Decided> {
  if (!userId) return { decision: { ok: false, code: "UNAUTHENTICATED" } };

  const [memberships, assignments, identity, representations, kase] = await Promise.all([
    db.membership.findMany({ where: { userId, user: { deletedAt: null } }, select: { organizationId: true, role: true } }),
    db.caseAssignment.findMany({ where: { userId }, select: { caseId: true } }),
    identityStatus(userId),
    db.representation.findMany({ where: { userId, status: "VERIFIED" }, select: { id: true, orgId: true } }),
    target.kind === "case"
      ? db.case.findFirst({ where: { id: target.caseId, deletedAt: null }, select: { creditorOrgId: true } })
      : null,
  ]);

  if (target.kind === "case" && !kase) return { decision: { ok: false, code: "NOT_FOUND" } };
  const actor: Actor = {
    userId,
    memberships: memberships.map((m) => ({ orgId: m.organizationId, role: m.role })),
    assignedCaseIds: assignments.map((a) => a.caseId),
    identity: identity.status,
    representedOrgIds: representations.map((r) => r.orgId),
  };
  const resource =
    target.kind === "case"
      ? { kind: "case" as const, caseId: target.caseId, ownerOrgId: kase!.creditorOrgId }
      : target;
  const orgId = resource.kind === "case" ? resource.ownerOrgId : resource.orgId;
  const acting: Acting = {
    actingForOrgId: orgId,
    identityVerificationId: identity.id,
    representationId: representations.find((r) => r.orgId === orgId)?.id,
  };
  return { decision: can(actor, action, resource), actor, acting };
}

// Every panel action and route asks here. Nothing comes from the session except the user id:
// memberships, case assignments, the person's identity, their representations and the case's owner are
// read from the database on every call, so a removed member, assignment, suspended identity or revoked
// representation is refused on the very next request (T06). Rights and grants join with A07, A13.
export async function guard(
  userId: string | null,
  action: Action,
  target: GuardTarget,
): Promise<{ ok: true; actor: Actor; acting: Acting } | GuardFailure> {
  const { decision, actor, acting } = await decide(userId, action, target);
  return decision.ok ? { ok: true, actor: actor!, acting: acting! } : decision;
}

// For the actions that bind a firm (offers, approvals, orders): a refusal for a missing identity or
// representation is recorded with its reason, who tried and for which firm.
export async function guardAudited(
  userId: string | null,
  action: Action,
  target: GuardTarget,
  environment: AppEnvironment,
): ReturnType<typeof guard> {
  const { decision, actor, acting } = await decide(userId, action, target);
  if (!decision.ok && (decision.code === "IDENTITY_REQUIRED" || decision.code === "REPRESENTATION_REQUIRED")) {
    await withAudit(async () => ({
      result: undefined,
      audit: {
        actorId: userId ?? undefined,
        action: `${action}.refused`,
        entityType: target.kind === "case" ? "Case" : "Organization",
        entityId: target.kind === "case" ? target.caseId : target.orgId,
        reason: decision.code,
        environment,
        ...acting,
      },
    }));
  }
  return decision.ok ? { ok: true, actor: actor!, acting: acting! } : decision;
}
