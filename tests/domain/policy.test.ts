import { describe, expect, it } from "vitest";
import { can, type Action, type Actor, type Decision, type Resource } from "@/lib/domain/policy";

const ORG_A = "org-a";
const ORG_Z = "org-z";
const CASE_1 = "case-1"; // A's case, assigned to the worker
const CASE_2 = "case-2"; // A's case, not assigned

const owner: Actor = { userId: "a", memberships: [{ orgId: ORG_A, role: "OWNER" }], assignedCaseIds: [], identity: "VERIFIED", representedOrgIds: [ORG_A], mfa: true };
const worker: Actor = { userId: "a-w", memberships: [{ orgId: ORG_A, role: "WORKER" }], assignedCaseIds: [CASE_1], identity: "VERIFIED", representedOrgIds: [], mfa: true };
const other: Actor = { userId: "z", memberships: [{ orgId: ORG_Z, role: "OWNER" }], assignedCaseIds: [CASE_1], identity: "VERIFIED", representedOrgIds: [ORG_Z], mfa: true };
const nobody: Actor = { userId: "n", memberships: [], assignedCaseIds: [], identity: "VERIFIED", representedOrgIds: [], mfa: true };
const unverified: Actor = { ...owner, userId: "a-u", identity: "NOT_VERIFIED" };
const pending: Actor = { ...owner, userId: "a-p", identity: "IN_PROGRESS" };
const rejected: Actor = { ...owner, userId: "a-r", identity: "REJECTED" };
const suspended: Actor = { ...owner, userId: "a-s", identity: "SUSPENDED" };
// Verified person, but support has not verified (or has revoked) the authority to act for A (A06).
const unrepresented: Actor = { ...owner, userId: "a-n", representedOrgIds: [] };
// E03: verified and represented, but no confirmed second factor.
const noMfa: Actor = { ...owner, userId: "a-m", mfa: false };
const unverifiedNoMfa: Actor = { ...unverified, userId: "a-um", mfa: false };
const representsOtherFirm: Actor = { ...owner, userId: "a-o", memberships: [...owner.memberships, { orgId: ORG_Z, role: "OWNER" }], representedOrgIds: [ORG_Z] };

const case1: Resource = { kind: "case", caseId: CASE_1, ownerOrgId: ORG_A };
const case2: Resource = { kind: "case", caseId: CASE_2, ownerOrgId: ORG_A };
const orgA: Resource = { kind: "org", orgId: ORG_A };
const doc1: Resource = { kind: "document", documentVersionId: "v-1", caseId: CASE_1, ownerOrgId: ORG_A };
const doc2: Resource = { kind: "document", documentVersionId: "v-2", caseId: CASE_2, ownerOrgId: ORG_A };
// Support with a live break-glass row (SupportAccess) for case 1 only (A08).
const support: Actor = { ...nobody, userId: "s", memberships: [{ orgId: "org-s", role: "OWNER" }], supportCaseIds: [CASE_1] };

// An attorney (own firm org-l) holding an order on case 1 that shares version v-1 only (B14).
const attorney: Actor = { ...nobody, userId: "l", memberships: [{ orgId: "org-l", role: "OWNER" }], attorneyShares: [{ orgId: "org-l", docVersionIds: ["v-1"] }] };

const ALLOW: Decision = { ok: true };
const FORBIDDEN: Decision = { ok: false, code: "FORBIDDEN" };
const NOT_FOUND: Decision = { ok: false, code: "NOT_FOUND" };
const IDENTITY_REQUIRED: Decision = { ok: false, code: "IDENTITY_REQUIRED" };
const REPRESENTATION_REQUIRED: Decision = { ok: false, code: "REPRESENTATION_REQUIRED" };
const MFA_REQUIRED: Decision = { ok: false, code: "MFA_REQUIRED" };
const BREAK_GLASS: Decision = { ok: true, breakGlass: true };

const table: [string, Actor, Action, Resource, Decision][] = [
  ["E03: owner without MFA cannot approve", noMfa, "deal.approve", case2, MFA_REQUIRED],
  ["E03: owner without MFA cannot order", noMfa, "order.place", case2, MFA_REQUIRED],
  ["E03: owner without MFA cannot publish a COLLECT offer", noMfa, "offer.publishCollect", case2, MFA_REQUIRED],
  ["E03: owner without MFA cannot grant U1", noMfa, "assessment.grant", case2, MFA_REQUIRED],
  ["E03: owner without MFA still reads the case", noMfa, "case.read", case2, ALLOW],
  ["E03: identity is checked before MFA", unverifiedNoMfa, "deal.approve", case2, IDENTITY_REQUIRED],
  ["owner reads own case", owner, "case.read", case2, ALLOW],
  ["worker reads assigned case", worker, "case.read", case1, ALLOW],
  ["worker reads unassigned case", worker, "case.read", case2, FORBIDDEN],
  ["other firm reads the case (even with a stray assignment)", other, "case.read", case1, NOT_FOUND],
  ["no membership reads the case", nobody, "case.read", case1, NOT_FOUND],
  ["owner approves a deal", owner, "deal.approve", case2, ALLOW],
  ["worker approves a deal on an assigned case", worker, "deal.approve", case1, FORBIDDEN],
  ["other firm approves a deal", other, "deal.approve", case1, NOT_FOUND],
  ["owner places an order", owner, "order.place", orgA, ALLOW],
  ["worker places an order", worker, "order.place", orgA, FORBIDDEN],
  ["other firm places an order for A", other, "order.place", orgA, FORBIDDEN],
  ["owner publishes a SELL offer", owner, "offer.publishSell", case2, ALLOW],
  ["owner places a binding offer", owner, "offer.placeBinding", orgA, ALLOW],
  ["worker publishes a SELL offer", worker, "offer.publishSell", case1, FORBIDDEN],
  ["worker places a binding offer", worker, "offer.placeBinding", orgA, FORBIDDEN],
  ["worker publishes a COLLECT offer on an assigned case", worker, "offer.publishCollect", case1, FORBIDDEN],
  ["unverified owner publishes a COLLECT offer (gated by D4, not identity)", unverified, "offer.publishCollect", case2, ALLOW],
  // Binding actions need a VERIFIED person (T02, T04); reading does not.
  ["unverified owner reads own case", unverified, "case.read", case2, ALLOW],
  ["unverified owner publishes a SELL offer", unverified, "offer.publishSell", case2, IDENTITY_REQUIRED],
  ["unverified owner places a binding offer", unverified, "offer.placeBinding", orgA, IDENTITY_REQUIRED],
  ["unverified owner approves a deal", unverified, "deal.approve", case2, IDENTITY_REQUIRED],
  ["unverified owner places an order", unverified, "order.place", orgA, IDENTITY_REQUIRED],
  ["owner with a login in progress approves", pending, "deal.approve", case2, IDENTITY_REQUIRED],
  ["rejected owner places an order", rejected, "order.place", orgA, IDENTITY_REQUIRED],
  ["suspended owner publishes a SELL offer", suspended, "offer.publishSell", case2, IDENTITY_REQUIRED],
  ["unverified other firm publishes A's case", { ...other, identity: "NOT_VERIFIED" }, "offer.publishSell", case1, NOT_FOUND],
  // Binding actions also need a VERIFIED representation for the firm acted for (T02, T06); identity is checked first.
  ["unrepresented owner publishes a SELL offer", unrepresented, "offer.publishSell", case2, REPRESENTATION_REQUIRED],
  ["unrepresented owner places a binding offer", unrepresented, "offer.placeBinding", orgA, REPRESENTATION_REQUIRED],
  ["unrepresented owner approves a deal", unrepresented, "deal.approve", case2, REPRESENTATION_REQUIRED],
  ["unrepresented owner places an order", unrepresented, "order.place", orgA, REPRESENTATION_REQUIRED],
  ["owner represented only for another firm publishes A's case", representsOtherFirm, "offer.publishSell", case2, REPRESENTATION_REQUIRED],
  ["unrepresented owner reads own case", unrepresented, "case.read", case2, ALLOW],
  ["unrepresented owner publishes a COLLECT offer", unrepresented, "offer.publishCollect", case2, ALLOW],
  ["unverified and unrepresented owner gets IDENTITY_REQUIRED first", { ...unrepresented, identity: "NOT_VERIFIED" }, "deal.approve", case2, IDENTITY_REQUIRED],
  ["unrepresented owner submits representation evidence", unrepresented, "representation.submit", orgA, ALLOW],
  ["unverified owner submits representation evidence", { ...unrepresented, identity: "NOT_VERIFIED" }, "representation.submit", orgA, ALLOW],
  ["worker submits representation evidence", worker, "representation.submit", orgA, FORBIDDEN],
  ["other firm submits evidence for A", other, "representation.submit", orgA, FORBIDDEN],
  // Documents (A08): owner and assigned worker read and upload; other firms see nothing; support only by break-glass.
  ["owner reads a document of own case", owner, "document.read", doc2, ALLOW],
  ["unverified owner reads a document of own case", unverified, "document.read", doc2, ALLOW],
  ["worker reads a document of an assigned case", worker, "document.read", doc1, ALLOW],
  ["worker reads a document of an unassigned case", worker, "document.read", doc2, FORBIDDEN],
  ["other firm reads A's document", other, "document.read", doc1, NOT_FOUND],
  ["support with break-glass for the case reads its document", support, "document.read", doc1, BREAK_GLASS],
  ["support without break-glass for the case reads its document", support, "document.read", doc2, NOT_FOUND],
  ["support with break-glass reads the case card (not a file)", support, "case.read", case1, NOT_FOUND],
  ["owner uploads a document to own case", owner, "document.upload", case2, ALLOW],
  ["worker uploads to an assigned case", worker, "document.upload", case1, ALLOW],
  ["worker uploads to an unassigned case", worker, "document.upload", case2, FORBIDDEN],
  ["other firm uploads to A's case", other, "document.upload", case1, NOT_FOUND],
  ["support with break-glass uploads to the case", support, "document.upload", case1, NOT_FOUND],
  // Claim intake (B01): the owner opens and activates cases (binds nothing); an assigned worker edits claim items.
  ["owner opens a new case for own firm", owner, "case.create", orgA, ALLOW],
  ["unverified owner opens a new case (binds nothing)", unverified, "case.create", orgA, ALLOW],
  ["worker opens a new case", worker, "case.create", orgA, FORBIDDEN],
  ["other firm opens a case as firm A", other, "case.create", orgA, FORBIDDEN],
  ["owner edits claim items of own case", owner, "claim.edit", case2, ALLOW],
  ["worker edits claim items of an assigned case", worker, "claim.edit", case1, ALLOW],
  ["worker edits claim items of an unassigned case", worker, "claim.edit", case2, FORBIDDEN],
  ["other firm edits A's claim items", other, "claim.edit", case1, NOT_FOUND],
  ["owner activates own case", owner, "case.activate", case2, ALLOW],
  ["worker activates an assigned case (uses the firm's slot)", worker, "case.activate", case1, FORBIDDEN],
  ["other firm activates A's case", other, "case.activate", case1, NOT_FOUND],
  ["verified owner chooses a plan for the firm", owner, "plan.choose", orgA, ALLOW],
  ["worker chooses a plan", worker, "plan.choose", orgA, FORBIDDEN],
  ["unverified owner chooses a plan (binding)", unverified, "plan.choose", orgA, IDENTITY_REQUIRED],
  // Marketplace (A11): any member of a firm sees U0 summaries for it; only the owner says "Mám zájem".
  ["owner views offers for own firm", owner, "offer.view", orgA, ALLOW],
  ["unverified owner views offers", unverified, "offer.view", orgA, ALLOW],
  ["worker views offers for own firm", worker, "offer.view", orgA, ALLOW],
  ["other firm views offers as firm A", other, "offer.view", orgA, FORBIDDEN],
  ["no membership views offers", nobody, "offer.view", orgA, FORBIDDEN],
  ["owner says Mám zájem for own firm", owner, "offer.interest", orgA, ALLOW],
  ["unverified owner says Mám zájem (binds nothing)", unverified, "offer.interest", orgA, ALLOW],
  ["worker says Mám zájem", worker, "offer.interest", orgA, FORBIDDEN],
  ["other firm says Mám zájem as firm A", other, "offer.interest", orgA, FORBIDDEN],
  ["owner closes an offer on own case", owner, "offer.close", case2, ALLOW],
  ["worker closes an offer on an assigned case", worker, "offer.close", case1, FORBIDDEN],
  ["other firm closes A's offer", other, "offer.close", case1, NOT_FOUND],
  // Channels (A12): the owner's side writes on its case (assigned worker too); the counterparty firm's owner on its own channel.
  ["owner writes in a channel of own case", owner, "channel.message", case1, ALLOW],
  ["unverified owner writes in a channel (binds nothing)", unverified, "channel.message", case1, ALLOW],
  ["worker writes in a channel of an assigned case", worker, "channel.message", case1, ALLOW],
  ["worker writes in a channel of an unassigned case", worker, "channel.message", case2, FORBIDDEN],
  ["other firm writes in A's case channel", other, "channel.message", case1, NOT_FOUND],
  ["counterparty owner writes for own firm", owner, "channel.message", orgA, ALLOW],
  ["counterparty worker writes for own firm", worker, "channel.message", orgA, FORBIDDEN],
  ["other firm writes as firm A", other, "channel.message", orgA, FORBIDDEN],
  ["unverified owner proposes deal terms (binds nothing)", unverified, "deal.propose", case1, ALLOW],
  ["worker proposes deal terms on an assigned case", worker, "deal.propose", case1, FORBIDDEN],
  ["counterparty worker proposes deal terms", worker, "deal.propose", orgA, FORBIDDEN],
  ["worker reads the deal of an assigned case", worker, "deal.read", case1, ALLOW],
  ["worker reads the deal of an unassigned case", worker, "deal.read", case2, FORBIDDEN],
  ["other firm reads the deal of A's case", other, "deal.read", case1, NOT_FOUND],
  // U1 (A13): granting binds the owner's firm, accepting binds the grantee's; only their acting persons.
  ["owner grants U1 on own case", owner, "assessment.grant", case1, ALLOW],
  ["worker grants U1 on an assigned case", worker, "assessment.grant", case1, FORBIDDEN],
  ["unrepresented owner grants U1", unrepresented, "assessment.grant", case1, REPRESENTATION_REQUIRED],
  ["suspended owner grants U1", suspended, "assessment.grant", case1, IDENTITY_REQUIRED],
  ["other firm grants U1 on A's case", other, "assessment.grant", case1, NOT_FOUND],
  ["grantee owner accepts U1 for own firm", owner, "assessment.accept", orgA, ALLOW],
  ["unverified grantee owner accepts U1", unverified, "assessment.accept", orgA, IDENTITY_REQUIRED],
  ["grantee worker accepts U1", worker, "assessment.accept", orgA, FORBIDDEN],
  // A U1 grant in force lets the grantee firm's verified owner read the versions in scope, nothing else.
  ["grantee owner reads a version in scope", { ...other, grants: [{ granteeOrgId: ORG_Z, docVersionIds: ["v-1"] }] }, "document.read", doc1, { ok: true, viaGrantOrgId: ORG_Z }],
  ["grantee owner reads a version outside the scope", { ...other, grants: [{ granteeOrgId: ORG_Z, docVersionIds: ["v-1"] }] }, "document.read", doc2, NOT_FOUND],
  ["suspended grantee owner reads a version in scope", { ...other, identity: "SUSPENDED", grants: [{ granteeOrgId: ORG_Z, docVersionIds: ["v-1"] }] }, "document.read", doc1, NOT_FOUND],
  ["grantee worker reads a version in scope", { ...other, memberships: [{ orgId: ORG_Z, role: "WORKER" }], grants: [{ granteeOrgId: ORG_Z, docVersionIds: ["v-1"] }] }, "document.read", doc1, NOT_FOUND],
  // Attorney (B14): an unrevoked ATTORNEY right from a legal order lets the attorney read exactly the
  // versions the client shared in it; never the case card, other versions or a binding action.
  ["attorney reads a version shared in the order", attorney, "document.read", doc1, { ok: true, viaAttorneyOrgId: "org-l" }],
  ["attorney reads a version not shared", attorney, "document.read", doc2, NOT_FOUND],
  ["attorney reads the case card", attorney, "case.read", case1, NOT_FOUND],
  ["attorney uploads to the case", attorney, "document.upload", case1, NOT_FOUND],
  // C03: an agency holding the mandate reads exactly the handover package of its deal.
  ["mandate agency reads a version in its package", { ...nobody, userId: "x", memberships: [{ orgId: "org-x", role: "WORKER" }], packages: [{ orgId: "org-x", docVersionIds: ["v-1"] }] }, "document.read", doc1, { ok: true, viaMandateOrgId: "org-x" }],
  ["mandate agency reads a version outside its package", { ...nobody, userId: "x", memberships: [{ orgId: "org-x", role: "OWNER" }], packages: [{ orgId: "org-x", docVersionIds: ["v-1"] }] }, "document.read", doc2, NOT_FOUND],
  ["mandate agency uploads to the case", { ...nobody, userId: "x", memberships: [{ orgId: "org-x", role: "OWNER" }], packages: [{ orgId: "org-x", docVersionIds: ["v-1"] }] }, "document.upload", case1, NOT_FOUND],
  ["worker orders an attorney", worker, "legal.order", case1, FORBIDDEN],
  ["owner orders an attorney", owner, "legal.order", case1, ALLOW],
  ["unrepresented owner orders an attorney", unrepresented, "legal.order", case1, REPRESENTATION_REQUIRED],
];

describe("can(actor, action, resource)", () => {
  it.each(table)("%s", (_name, actor, action, resource, expected) => {
    expect(can(actor, action, resource)).toEqual(expected);
  });
});
