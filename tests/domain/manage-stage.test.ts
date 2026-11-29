import { describe, expect, it } from "vitest";
import type { ManageStage } from "@prisma/client";
import { assertManageTransition, ManageTransitionError } from "@/lib/domain/manage-stage";

const ALL: ManageStage[] = [
  "DRAFT",
  "ACTIVE",
  "REMINDED",
  "PRESUIT_DRAFTED",
  "PRESUIT_SENT",
  "LAWSUIT_DRAFTED",
  "WITH_ATTORNEY",
  "PAID",
  "WRITTEN_OFF",
  "SOLD",
  "LEGACY",
];

describe("manage-stage machine", () => {
  it("rejects DRAFT -> PRESUIT_SENT", () => {
    expect(() => assertManageTransition("DRAFT", "PRESUIT_SENT")).toThrow(ManageTransitionError);
  });

  it("walks the escalation chain one step at a time", () => {
    const chain: ManageStage[] = ["DRAFT", "ACTIVE", "REMINDED", "PRESUIT_DRAFTED", "PRESUIT_SENT", "LAWSUIT_DRAFTED", "WITH_ATTORNEY"];
    for (let i = 0; i < chain.length - 1; i++) {
      expect(() => assertManageTransition(chain[i], chain[i + 1])).not.toThrow();
    }
  });

  it("does not skip a step of the chain", () => {
    expect(() => assertManageTransition("ACTIVE", "PRESUIT_DRAFTED")).toThrow(ManageTransitionError);
    expect(() => assertManageTransition("REMINDED", "PRESUIT_SENT")).toThrow(ManageTransitionError);
    expect(() => assertManageTransition("PRESUIT_DRAFTED", "LAWSUIT_DRAFTED")).toThrow(ManageTransitionError);
  });

  it("lets an active case end as PAID, WRITTEN_OFF or SOLD at any working stage", () => {
    for (const from of ["ACTIVE", "PRESUIT_SENT", "WITH_ATTORNEY"] as ManageStage[]) {
      for (const to of ["PAID", "WRITTEN_OFF", "SOLD"] as ManageStage[]) {
        expect(() => assertManageTransition(from, to)).not.toThrow();
      }
    }
  });

  it("keeps a draft out of the exits until it is activated", () => {
    expect(() => assertManageTransition("DRAFT", "PAID")).toThrow(ManageTransitionError);
    expect(() => assertManageTransition("DRAFT", "SOLD")).toThrow(ManageTransitionError);
  });

  it("never moves a finished or legacy case, and nothing moves into LEGACY", () => {
    for (const from of ["PAID", "WRITTEN_OFF", "SOLD", "LEGACY"] as ManageStage[]) {
      for (const to of ALL) expect(() => assertManageTransition(from, to)).toThrow(ManageTransitionError);
    }
    for (const from of ALL) expect(() => assertManageTransition(from, "LEGACY")).toThrow(ManageTransitionError);
  });

  it("names both stages in the error", () => {
    expect(() => assertManageTransition("DRAFT", "PRESUIT_SENT")).toThrow("DRAFT -> PRESUIT_SENT");
  });
});
