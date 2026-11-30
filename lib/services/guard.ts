import type { AppEnvironment } from "@prisma/client";
import { db } from "@/lib/db";
import { withAudit } from "@/lib/audit";
import { can, type Action, type Actor, type Decision, type Resource } from "@/lib/domain/policy";
import { identityStatus } from "@/lib/services/identity";
import { liveSupportCaseIds } from "@/lib/services/support-access";

export type GuardTarget =
  | { kind: "case"; caseId: string }
  | { kind: "org"; orgId: string }
  | { kind: "document"; documentVersionId: string }
  // A12: acting for orgId in this channel. The owner's side is checked on the offer's case, the
  // counterparty on its own firm; a firm on neither side gets NOT_FOUND.
  | { kind: "channel"; channelId: string; orgId: string };

export type GuardFailure = {
  ok: false;
  code: "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" | "IDENTITY_REQUIRED" | "REPRESENTATION_REQUIRED";
};

// Audit fields of an action: who acted (identity row) and for whom (firm and representation row).
export type Acting = { actingForOrgId: string; identityVerificationId?: string; representationId?: string };

type Decided = { decision: Decision | GuardFailure; actor?: Actor; acting?: Acting };

async function decide(userId: string | null, action: Action, target: GuardTarget): Promise<Decided> {
  if (!userId) return { decision: { ok: false, code: "UNAUTHENTICATED" } };
  if (target.kind === "channel") {
    const ch = await db.channel.findFirst({
      where: { id: target.channelId, offer: { case: { deletedAt: null } } },
      select: { counterpartyOrgId: true, offer: { select: { caseId: true, case: { select: { ownerOrgId: true } } } } },
    });
    if (ch?.offer.case.ownerOrgId === target.orgId) return decide(userId, action, { kind: "case", caseId: ch.offer.caseId });
    if (ch?.counterpartyOrgId === target.orgId) return decide(userId, action, { kind: "org", orgId: target.orgId });
    return { decision: { ok: false, code: "NOT_FOUND" } };
  }

  const [memberships, assignments, identity, representations, kase, doc, supportCaseIds] = await Promise.all([
    db.membership.findMany({ where: { userId, user: { deletedAt: null } }, select: { organizationId: true, role: true } }),
    db.caseAssignment.findMany({ where: { userId }, select: { caseId: true } }),
    identityStatus(userId),
    db.representation.findMany({ where: { userId, status: "VERIFIED" }, select: { id: true, orgId: true } }),
    target.kind === "case"
      ? db.case.findFirst({ where: { id: target.caseId, deletedAt: null }, select: { ownerOrgId: true } })
      : null,
    target.kind === "document"
      ? db.documentVersion.findFirst({
          where: { id: target.documentVersionId, case: { deletedAt: null } },
          select: { caseId: true, case: { select: { ownerOrgId: true } } },
        })
      : null,
    liveSupportCaseIds(userId),
  ]);

  if (target.kind === "case" && !kase) return { decision: { ok: false, code: "NOT_FOUND" } };
  if (target.kind === "document" && !doc) return { decision: { ok: false, code: "NOT_FOUND" } };
  const actor: Actor = {
    userId,
    memberships: memberships.map((m) => ({ orgId: m.organizationId, role: m.role })),
    assignedCaseIds: assignments.map((a) => a.caseId),
    identity: identity.status,
    representedOrgIds: representations.map((r) => r.orgId),
    supportCaseIds,
  };
  const resource: Resource =
    target.kind === "case"
      ? { kind: "case", caseId: target.caseId, ownerOrgId: kase!.ownerOrgId }
      : target.kind === "document"
        ? { kind: "document", documentVersionId: target.documentVersionId, caseId: doc!.caseId, ownerOrgId: doc!.case.ownerOrgId }
        : target;
  const orgId = resource.kind === "org" ? resource.orgId : resource.ownerOrgId;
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
// breakGlass: allowed only through support's SupportAccess row; the caller audits the read (A08).
export async function guard(
  userId: string | null,
  action: Action,
  target: GuardTarget,
): Promise<{ ok: true; actor: Actor; acting: Acting; breakGlass?: true } | GuardFailure> {
  const { decision, actor, acting } = await decide(userId, action, target);
  if (!decision.ok) return decision;
  return { ok: true, actor: actor!, acting: acting!, ...(decision.breakGlass && { breakGlass: true as const }) };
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
        entityType: { case: "Case", org: "Organization", document: "DocumentVersion", channel: "Channel" }[target.kind],
        entityId: target.kind === "case" ? target.caseId : target.kind === "org" ? target.orgId : target.kind === "channel" ? target.channelId : target.documentVersionId,
        reason: decision.code,
        environment,
        ...acting,
      },
    }));
  }
  return decision.ok ? { ok: true, actor: actor!, acting: acting! } : decision;
}
