import type { IdentityStatus, MemberRole } from "@prisma/client";

// Who may do what (spec §7). Pure: the caller (lib/services/guard.ts) loads the actor's
// current state from the database on every call and passes it in.

export type Actor = {
  userId: string;
  memberships: { orgId: string; role: MemberRole }[];
  assignedCaseIds: string[];
  identity: IdentityStatus; // current Bank iD status of the person
  representedOrgIds: string[]; // firms support has VERIFIED this person may act for (A06)
};

export type Action =
  | "case.read"
  | "deal.approve"
  | "order.place"
  | "offer.publishSell"
  | "offer.publishCollect"
  | "offer.placeBinding"
  | "representation.submit";

// Actions that bind the firm: only a person with a VERIFIED identity ("who") and a VERIFIED
// representation of that firm ("for whom") may take them (spec §7, T02, T06).
const BINDING: ReadonlySet<Action> = new Set(["deal.approve", "order.place", "offer.publishSell", "offer.placeBinding"]);

export type Resource =
  | { kind: "case"; caseId: string; ownerOrgId: string }
  | { kind: "org"; orgId: string };

// NOT_FOUND for another firm's case, so a probe cannot tell whether the case exists.
export type Decision = { ok: true } | { ok: false; code: "FORBIDDEN" | "NOT_FOUND" | "IDENTITY_REQUIRED" | "REPRESENTATION_REQUIRED" };

const ALLOW: Decision = { ok: true };
const FORBIDDEN: Decision = { ok: false, code: "FORBIDDEN" };
const NOT_FOUND: Decision = { ok: false, code: "NOT_FOUND" };
const IDENTITY_REQUIRED: Decision = { ok: false, code: "IDENTITY_REQUIRED" };
const REPRESENTATION_REQUIRED: Decision = { ok: false, code: "REPRESENTATION_REQUIRED" };

export function can(actor: Actor, action: Action, resource: Resource): Decision {
  const orgId = resource.kind === "case" ? resource.ownerOrgId : resource.orgId;
  const role = actor.memberships.find((m) => m.orgId === orgId)?.role;
  if (!role) return resource.kind === "case" ? NOT_FOUND : FORBIDDEN;
  if (role === "OWNER") {
    if (!BINDING.has(action)) return ALLOW;
    if (actor.identity !== "VERIFIED") return IDENTITY_REQUIRED;
    return actor.representedOrgIds.includes(orgId) ? ALLOW : REPRESENTATION_REQUIRED;
  }

  // WORKER: reads assigned cases only; never approves, sells or orders.
  if (action === "case.read" && resource.kind === "case") {
    return actor.assignedCaseIds.includes(resource.caseId) ? ALLOW : FORBIDDEN;
  }
  return FORBIDDEN;
}
