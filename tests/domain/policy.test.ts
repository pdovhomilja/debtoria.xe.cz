import { describe, expect, it } from "vitest";
import { can, type Action, type Actor, type Decision, type Resource } from "@/lib/domain/policy";

const ORG_A = "org-a";
const ORG_Z = "org-z";
const CASE_1 = "case-1"; // A's case, assigned to the worker
const CASE_2 = "case-2"; // A's case, not assigned

const owner: Actor = { userId: "a", memberships: [{ orgId: ORG_A, role: "OWNER" }], assignedCaseIds: [], identity: "VERIFIED", representedOrgIds: [ORG_A] };
const worker: Actor = { userId: "a-w", memberships: [{ orgId: ORG_A, role: "WORKER" }], assignedCaseIds: [CASE_1], identity: "VERIFIED", representedOrgIds: [] };
const other: Actor = { userId: "z", memberships: [{ orgId: ORG_Z, role: "OWNER" }], assignedCaseIds: [CASE_1], identity: "VERIFIED", representedOrgIds: [ORG_Z] };
const nobody: Actor = { userId: "n", memberships: [], assignedCaseIds: [], identity: "VERIFIED", representedOrgIds: [] };
const unverified: Actor = { ...owner, userId: "a-u", identity: "NOT_VERIFIED" };
const pending: Actor = { ...owner, userId: "a-p", identity: "IN_PROGRESS" };
const rejected: Actor = { ...owner, userId: "a-r", identity: "REJECTED" };
const suspended: Actor = { ...owner, userId: "a-s", identity: "SUSPENDED" };
// Verified person, but support has not verified (or has revoked) the authority to act for A (A06).
const unrepresented: Actor = { ...owner, userId: "a-n", representedOrgIds: [] };
const representsOtherFirm: Actor = { ...owner, userId: "a-o", memberships: [...owner.memberships, { orgId: ORG_Z, role: "OWNER" }], representedOrgIds: [ORG_Z] };

const case1: Resource = { kind: "case", caseId: CASE_1, ownerOrgId: ORG_A };
const case2: Resource = { kind: "case", caseId: CASE_2, ownerOrgId: ORG_A };
const orgA: Resource = { kind: "org", orgId: ORG_A };

const ALLOW: Decision = { ok: true };
const FORBIDDEN: Decision = { ok: false, code: "FORBIDDEN" };
const NOT_FOUND: Decision = { ok: false, code: "NOT_FOUND" };
const IDENTITY_REQUIRED: Decision = { ok: false, code: "IDENTITY_REQUIRED" };
const REPRESENTATION_REQUIRED: Decision = { ok: false, code: "REPRESENTATION_REQUIRED" };

const table: [string, Actor, Action, Resource, Decision][] = [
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
];

describe("can(actor, action, resource)", () => {
  it.each(table)("%s", (_name, actor, action, resource, expected) => {
    expect(can(actor, action, resource)).toEqual(expected);
  });
});
