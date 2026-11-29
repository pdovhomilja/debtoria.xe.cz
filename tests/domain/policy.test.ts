import { describe, expect, it } from "vitest";
import { can, type Action, type Actor, type Decision, type Resource } from "@/lib/domain/policy";

const ORG_A = "org-a";
const ORG_Z = "org-z";
const CASE_1 = "case-1"; // A's case, assigned to the worker
const CASE_2 = "case-2"; // A's case, not assigned

const owner: Actor = { userId: "a", memberships: [{ orgId: ORG_A, role: "OWNER" }], assignedCaseIds: [] };
const worker: Actor = { userId: "a-w", memberships: [{ orgId: ORG_A, role: "WORKER" }], assignedCaseIds: [CASE_1] };
const other: Actor = { userId: "z", memberships: [{ orgId: ORG_Z, role: "OWNER" }], assignedCaseIds: [CASE_1] };
const nobody: Actor = { userId: "n", memberships: [], assignedCaseIds: [] };

const case1: Resource = { kind: "case", caseId: CASE_1, ownerOrgId: ORG_A };
const case2: Resource = { kind: "case", caseId: CASE_2, ownerOrgId: ORG_A };
const orgA: Resource = { kind: "org", orgId: ORG_A };

const ALLOW: Decision = { ok: true };
const FORBIDDEN: Decision = { ok: false, code: "FORBIDDEN" };
const NOT_FOUND: Decision = { ok: false, code: "NOT_FOUND" };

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
];

describe("can(actor, action, resource)", () => {
  it.each(table)("%s", (_name, actor, action, resource, expected) => {
    expect(can(actor, action, resource)).toEqual(expected);
  });
});
