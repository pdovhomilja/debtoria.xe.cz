import type { IdentityStatus, MemberRole } from "@prisma/client";

// Who may do what (spec §7). Pure: the caller (lib/services/guard.ts) loads the actor's
// current state from the database on every call and passes it in.

export type Actor = {
  userId: string;
  memberships: { orgId: string; role: MemberRole }[];
  assignedCaseIds: string[];
  identity: IdentityStatus; // current Bank iD status of the person
  representedOrgIds: string[]; // firms support has VERIFIED this person may act for (A06)
  mfa: boolean; // the person has confirmed a TOTP second factor (E03)
  supportCaseIds?: string[]; // cases a live support account holds an unexpired SupportAccess for (A08)
  grants?: { granteeOrgId: string; docVersionIds: string[] }[]; // U1 grants in force for the person's firms (A13)
  mandateOrgIds?: string[]; // the person's firms holding an unrevoked AGENCY_MANDATE on the target case (B04)
  attorneyShares?: { orgId: string; docVersionIds: string[] }[]; // the person's legal orders on the target's case with an unrevoked ATTORNEY right (B14)
  archiveOrgIds?: string[]; // the person's firms that sold the target case: an unrevoked ARCHIVE_READONLY right (D05)
  packages?: { orgId: string; docVersionIds: string[] }[]; // handover packages of the person's firms' unrevoked AGENCY_MANDATE rights on the target's case (C03)
};

export type Action =
  | "case.read"
  | "document.read"
  | "document.upload"
  | "deal.approve"
  | "deal.propose" // propose deal terms in a channel (A15): owners of either side, never a worker
  | "deal.read" // the confirmation screen (A15)
  | "order.place"
  | "offer.publishSell"
  | "offer.publishCollect"
  | "offer.placeBinding"
  | "offer.close"
  | "offer.view"
  | "offer.interest"
  | "channel.message" // read and write in a channel (A12); U1 and moderation rules live in lib/services/channels.ts
  | "assessment.grant" // grant or revoke U1 on the owner's case (A13)
  | "assessment.accept" // accept U1 terms for the grantee firm (A13)
  | "representation.submit"
  | "case.create" // open a new case for the firm (B01)
  | "claim.edit" // add, correct and confirm claim items (B01)
  | "case.activate" // DRAFT → ACTIVE, uses one of the firm's monthly slots (B01): owners only
  | "plan.choose" // start a trial or pay a plan for the firm (B02): binding, like an order
  | "payment.record" // record a debtor payment, set the allocation mode (B04): owners, or an agency owner with a mandate
  | "dispatch.send" // send a document to the debtor ("Odeslat upomínku", B09), or activate automatic reminders (B11): owners only, on an explicit click
  | "legal.order" // order an attorney's review on the case and choose the shared documents (B14): binding, owners only
  | "wanted.save" // save or remove the firm's Kupuji "hledám" profile (D02): owners only, binds nothing
  | "dispute.resume"; // resume escalation and scheduled debtor messages after a dispute, with a reason (B11): owners only

// Actions that bind the firm: only a person with a VERIFIED identity ("who") and a VERIFIED
// representation of that firm ("for whom") may take them (spec §7, T02, T06).
const BINDING: ReadonlySet<Action> = new Set([
  "deal.approve",
  "order.place",
  "plan.choose",
  "offer.publishSell",
  "offer.placeBinding",
  "assessment.grant",
  "assessment.accept",
  "legal.order",
]);

// Actions that need the person's second factor (E03): every binding action, and publishing any offer.
const MFA_ACTIONS: ReadonlySet<Action> = new Set([...BINDING, "offer.publishCollect"]);

// What a WORKER may do, on assigned cases only.
const WORKER_ACTIONS: ReadonlySet<Action> = new Set(["case.read", "document.read", "document.upload", "claim.edit", "channel.message", "deal.read"]);

export type Resource =
  | { kind: "case"; caseId: string; ownerOrgId: string }
  | { kind: "org"; orgId: string }
  | { kind: "document"; documentVersionId: string; caseId: string; ownerOrgId: string };

// NOT_FOUND for another firm's case, so a probe cannot tell whether the case exists.
// breakGlass: allowed only through a SupportAccess row; the caller audits the read.
// viaGrantOrgId: a document read by a firm outside the case under a U1 grant in force (A13).
// viaMandateOrgId: the agency firm acting on the case under its AGENCY_MANDATE (B04), or reading its handover package (C03).
// viaAttorneyOrgId: the attorney's firm reading a version the client shared in a legal order (B14).
export type Decision = { ok: true; breakGlass?: true; viaGrantOrgId?: string; viaMandateOrgId?: string; viaAttorneyOrgId?: string } | { ok: false; code: "FORBIDDEN" | "NOT_FOUND" | "IDENTITY_REQUIRED" | "REPRESENTATION_REQUIRED" | "MFA_REQUIRED" };

const ALLOW: Decision = { ok: true };
const FORBIDDEN: Decision = { ok: false, code: "FORBIDDEN" };
const NOT_FOUND: Decision = { ok: false, code: "NOT_FOUND" };
const IDENTITY_REQUIRED: Decision = { ok: false, code: "IDENTITY_REQUIRED" };
const REPRESENTATION_REQUIRED: Decision = { ok: false, code: "REPRESENTATION_REQUIRED" };
const MFA_REQUIRED: Decision = { ok: false, code: "MFA_REQUIRED" };

export function can(actor: Actor, action: Action, resource: Resource): Decision {
  const orgId = resource.kind === "org" ? resource.orgId : resource.ownerOrgId;
  const role = actor.memberships.find((m) => m.orgId === orgId)?.role;
  if (!role) {
    if (action === "document.read" && resource.kind === "document" && actor.supportCaseIds?.includes(resource.caseId)) {
      return { ok: true, breakGlass: true };
    }
    // U1: an OWNER of a firm holding a grant in force whose scope names this version, with a VERIFIED
    // identity (the counterparty side of a channel is its firm's owner, as for channel.message).
    if (action === "document.read" && resource.kind === "document" && actor.identity === "VERIFIED") {
      const g = actor.grants?.find(
        (x) => x.docVersionIds.includes(resource.documentVersionId) && actor.memberships.some((m) => m.orgId === x.granteeOrgId && m.role === "OWNER"),
      );
      if (g) return { ok: true, viaGrantOrgId: g.granteeOrgId };
    }
    if (action === "document.read" && resource.kind === "document") {
      const share = actor.attorneyShares?.find((x) => x.docVersionIds.includes(resource.documentVersionId));
      if (share) return { ok: true, viaAttorneyOrgId: share.orgId };
    }
    // C03: any member of an agency holding the mandate reads the versions in its deal's handover package.
    if (action === "document.read" && resource.kind === "document") {
      const pkg = actor.packages?.find((x) => x.docVersionIds.includes(resource.documentVersionId));
      if (pkg) return { ok: true, viaMandateOrgId: pkg.orgId };
    }
    if (action === "payment.record" && resource.kind === "case") {
      const agency = actor.mandateOrgIds?.find((id) => actor.memberships.some((m) => m.orgId === id && m.role === "OWNER"));
      if (agency) return { ok: true, viaMandateOrgId: agency };
    }
    // D05: the firm that sold the case knows it exists, and may do nothing on it any more (its archive
    // is read through readArchive in lib/services/cases.ts, never through these actions).
    if (actor.archiveOrgIds?.length) return FORBIDDEN;
    return resource.kind === "org" ? FORBIDDEN : NOT_FOUND;
  }
  if (role === "OWNER") {
    if (BINDING.has(action)) {
      if (actor.identity !== "VERIFIED") return IDENTITY_REQUIRED;
      if (!actor.representedOrgIds.includes(orgId)) return REPRESENTATION_REQUIRED;
    }
    return MFA_ACTIONS.has(action) && !actor.mfa ? MFA_REQUIRED : ALLOW;
  }

  // Any member sees the U0 marketplace for their firm (A11); "Mám zájem" stays with the owner.
  if (action === "offer.view") return ALLOW;

  // WORKER: reads assigned cases and their documents, uploads to them; never approves, sells or orders.
  if (WORKER_ACTIONS.has(action) && resource.kind !== "org") {
    return actor.assignedCaseIds.includes(resource.caseId) ? ALLOW : FORBIDDEN;
  }
  return FORBIDDEN;
}
