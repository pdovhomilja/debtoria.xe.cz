import type { AppEnvironment } from "@prisma/client";
import { db } from "@/lib/db";
import { withAudit } from "@/lib/audit";
import { can, type Action, type Actor, type Decision, type Resource } from "@/lib/domain/policy";
import { identityStatus } from "@/lib/services/identity";
import { liveSupportCaseIds } from "@/lib/services/support-access";
import { buyerSeesChannel, inForceWhere } from "@/lib/domain/visibility";

export type GuardTarget =
  | { kind: "case"; caseId: string }
  | { kind: "org"; orgId: string }
  | { kind: "document"; documentVersionId: string }
  // A12: acting for orgId in this channel. The owner's side is checked on the offer's case, the
  // counterparty on its own firm; a firm on neither side gets NOT_FOUND.
  | { kind: "channel"; channelId: string; orgId: string };

export type GuardFailure = {
  ok: false;
  code: "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND" | "IDENTITY_REQUIRED" | "REPRESENTATION_REQUIRED" | "MFA_REQUIRED";
};

// Audit fields of an action: who acted (identity row) and for whom (firm and representation row).
export type Acting = { actingForOrgId: string; identityVerificationId?: string; representationId?: string };

type Decided = { decision: Decision | GuardFailure; actor?: Actor; acting?: Acting };

async function decide(userId: string | null, action: Action, target: GuardTarget): Promise<Decided> {
  if (!userId) return { decision: { ok: false, code: "UNAUTHENTICATED" } };
  if (target.kind === "channel") {
    const ch = await db.channel.findFirst({
      where: { id: target.channelId, offer: { case: { deletedAt: null } } },
      select: { counterpartyOrgId: true, createdAt: true, offer: { select: { caseId: true, case: { select: { ownerOrgId: true } } } } },
    });
    if (ch?.offer.case.ownerOrgId === target.orgId && buyerSeesChannel(ch, target.orgId, await purchasedAt(ch.offer.caseId, target.orgId))) return decide(userId, action, { kind: "case", caseId: ch.offer.caseId });
    if (ch?.counterpartyOrgId === target.orgId) return decide(userId, action, { kind: "org", orgId: target.orgId });
    return { decision: { ok: false, code: "NOT_FOUND" } };
  }

  const [memberships, assignments, identity, representations, kase, doc, supportCaseIds, mandates, person] = await Promise.all([
    db.membership.findMany({ where: { userId, user: { deletedAt: null, deactivatedAt: null } }, select: { organizationId: true, role: true } }),
    db.caseAssignment.findMany({ where: { userId }, select: { caseId: true } }),
    identityStatus(userId),
    db.representation.findMany({ where: { userId, status: "VERIFIED" }, select: { id: true, orgId: true } }),
    target.kind === "case"
      ? db.case.findFirst({ where: { id: target.caseId, deletedAt: null }, select: { ownerOrgId: true } })
      : null,
    target.kind === "document"
      ? db.documentVersion.findFirst({
          where: { id: target.documentVersionId, case: { deletedAt: null } },
          select: { caseId: true, visibility: true, createdAt: true, case: { select: { ownerOrgId: true } } },
        })
      : null,
    liveSupportCaseIds(userId),
    target.kind === "case"
      ? db.caseRight.findMany({
          where: { caseId: target.caseId, kind: { in: ["AGENCY_MANDATE", "ARCHIVE_READONLY"] }, revokedAt: null, org: { memberships: { some: { userId } } } },
          select: { orgId: true, kind: true },
        })
      : [],
    db.user.findUnique({ where: { id: userId }, select: { mfaEnabled: true } }),
  ]);

  if (target.kind === "case" && !kase) return { decision: { ok: false, code: "NOT_FOUND" } };
  if (target.kind === "document" && !doc) return { decision: { ok: false, code: "NOT_FOUND" } };
  // U1 grants reach only SHARED_REDACTED versions; read again on every call, so a revoke, the end
  // of validUntil or a suspended identity refuses the next request (T08, T10).
  const grants =
    target.kind === "document" && doc!.visibility === "SHARED_REDACTED"
      ? await db.accessGrant.findMany({
          where: {
            ...inForceWhere(new Date()),
            granteeOrgId: { in: memberships.map((m) => m.organizationId) },
            offer: { caseId: doc!.caseId },
            scopeDocVersionIds: { has: target.documentVersionId },
          },
          select: { granteeOrgId: true, scopeDocVersionIds: true },
        })
      : [];
  // B14: versions the client shared in this person's legal orders (and the version the attorney issued, B15) on the document's case, while the
  // order's ATTORNEY right is unrevoked and support still holds the attorney VERIFIED. Read on every call.
  const attorneyRights =
    target.kind === "document"
      ? await db.caseRight.findMany({
          where: { caseId: doc!.caseId, kind: "ATTORNEY", revokedAt: null, sourceLegalOrderId: { not: null }, org: { memberships: { some: { userId } } } },
          select: { orgId: true, sourceLegalOrderId: true },
        })
      : [];
  const attorneyOrders = attorneyRights.length
    ? await db.legalOrder.findMany({
        where: { id: { in: attorneyRights.map((r) => r.sourceLegalOrderId!) }, attorneyUserId: userId, attorney: { deletedAt: null, attorneyProfile: { status: "VERIFIED" } } },
        select: { id: true, sharedDocVersionIds: true, issuedDocVersionId: true },
      })
    : [];
  // C03: the handover package of each unrevoked AGENCY_MANDATE right of this person's firms on the
  // document's case, read on every call, so a revoked mandate refuses the next download.
  const mandateRights =
    target.kind === "document"
      ? await db.caseRight.findMany({
          where: { caseId: doc!.caseId, kind: "AGENCY_MANDATE", revokedAt: null, sourceDealId: { not: null }, org: { memberships: { some: { userId } } } },
          select: { orgId: true, sourceDealId: true },
        })
      : [];
  const packages = mandateRights.length
    ? await db.handoverPackage.findMany({ where: { dealId: { in: mandateRights.map((r) => r.sourceDealId!) } }, select: { dealId: true, docVersionIds: true } })
    : [];
  const actor: Actor = {
    userId,
    memberships: memberships.map((m) => ({ orgId: m.organizationId, role: m.role })),
    assignedCaseIds: assignments.map((a) => a.caseId),
    identity: identity.status,
    representedOrgIds: representations.map((r) => r.orgId),
    mfa: person?.mfaEnabled ?? false,
    supportCaseIds,
    grants: grants.map((g) => ({ granteeOrgId: g.granteeOrgId, docVersionIds: g.scopeDocVersionIds })),
    mandateOrgIds: mandates.filter((m) => m.kind === "AGENCY_MANDATE").map((m) => m.orgId),
    archiveOrgIds: mandates.filter((m) => m.kind === "ARCHIVE_READONLY").map((m) => m.orgId),
    packages: packages.map((p) => ({ orgId: mandateRights.find((r) => r.sourceDealId === p.dealId)!.orgId, docVersionIds: p.docVersionIds })),
    attorneyShares: attorneyOrders.map((o) => ({ orgId: attorneyRights.find((r) => r.sourceLegalOrderId === o.id)!.orgId, docVersionIds: [...o.sharedDocVersionIds, ...(o.issuedDocVersionId ? [o.issuedDocVersionId] : [])] })),
  };
  const resource: Resource =
    target.kind === "case"
      ? { kind: "case", caseId: target.caseId, ownerOrgId: kase!.ownerOrgId }
      : target.kind === "document"
        ? { kind: "document", documentVersionId: target.documentVersionId, caseId: doc!.caseId, ownerOrgId: doc!.case.ownerOrgId }
        : target;
  let decision = can(actor, action, resource);
  // D04: the buyer's firm reads the seller's earlier versions only through the sale's package.
  if (decision.ok && !decision.breakGlass && resource.kind === "document" && actor.memberships.some((m) => m.orgId === resource.ownerOrgId)) {
    const visible = await buyerVisibleVersion(resource.caseId);
    if (visible && !visible({ id: resource.documentVersionId, createdAt: doc!.createdAt })) decision = { ok: false, code: "NOT_FOUND" };
  }
  const orgId = (decision.ok && (decision.viaGrantOrgId || decision.viaMandateOrgId || decision.viaAttorneyOrgId)) || (resource.kind === "org" ? resource.orgId : resource.ownerOrgId);
  const acting: Acting = {
    actingForOrgId: orgId,
    identityVerificationId: identity.id,
    representationId: representations.find((r) => r.orgId === orgId)?.id,
  };
  return { decision, actor, acting };
}

// A bought case (D04, Config.d3 LISTED_DOCS_ONLY): its owner sees a version created before the sale's
// handover only if the sale's package lists it; the completion evidence and later uploads stay visible.
// null for a case its owner did not buy. The sale = the deal behind the owner's unrevoked OWNER right.
export async function buyerVisibleVersion(caseId: string): Promise<((v: { id: string; createdAt: Date }) => boolean) | null> {
  const right = await db.caseRight.findFirst({
    where: { caseId, kind: "OWNER", revokedAt: null, sourceDealId: { not: null }, case: { origin: "PURCHASED" } },
    select: { sourceDealId: true },
  });
  if (!right) return null;
  const [handover, pkg] = await Promise.all([
    db.handover.findUniqueOrThrow({ where: { dealId: right.sourceDealId! }, select: { createdAt: true } }),
    db.handoverPackage.findUniqueOrThrow({ where: { dealId: right.sourceDealId! }, select: { docVersionIds: true } }),
  ]);
  return (v) => v.createdAt >= handover.createdAt || pkg.docVersionIds.includes(v.id);
}

// U09: a bought case's history starts when the handover of its purchase started (the same line as
// buyerVisibleVersion): what the seller did before is the seller's. null if the case was not bought.
export async function purchaseHandoverAt(caseId: string): Promise<Date | null> {
  const right = await db.caseRight.findFirst({
    where: { caseId, kind: "OWNER", revokedAt: null, sourceDealId: { not: null }, case: { origin: "PURCHASED" } },
    select: { sourceDealId: true },
  });
  if (!right) return null;
  const handover = await db.handover.findUniqueOrThrow({ where: { dealId: right.sourceDealId! }, select: { createdAt: true } });
  return handover.createdAt;
}

// When orgId bought the case: the grant of its OWNER right from the sale (D05). null if it did not buy it.
export async function purchasedAt(caseId: string, orgId: string): Promise<Date | null> {
  const right = await db.caseRight.findFirst({
    where: { caseId, orgId, kind: "OWNER", revokedAt: null, sourceDealId: { not: null }, case: { origin: "PURCHASED" } },
    select: { grantedAt: true },
  });
  return right?.grantedAt ?? null;
}

// Every panel action and route asks here. Nothing comes from the session except the user id:
// memberships, case assignments, the person's identity, their representations and the case's owner are
// read from the database on every call, so a removed member, assignment, suspended identity or revoked
// representation is refused on the very next request (T06), and so is a revoked or expired U1 grant (A13).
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

// For the actions that bind a firm (offers, approvals, orders): a refusal for a missing identity,
// representation or second factor (E03) is recorded with its reason, who tried and for which firm.
export async function guardAudited(
  userId: string | null,
  action: Action,
  target: GuardTarget,
  environment: AppEnvironment,
): ReturnType<typeof guard> {
  const { decision, actor, acting } = await decide(userId, action, target);
  if (!decision.ok && (decision.code === "IDENTITY_REQUIRED" || decision.code === "REPRESENTATION_REQUIRED" || decision.code === "MFA_REQUIRED")) {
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
