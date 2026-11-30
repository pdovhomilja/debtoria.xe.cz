import { describe, expect, it } from "vitest";
import { agencyAdmitted, entryVerdict } from "@/lib/domain/agency-entry";

// D4 (spec §9, O8): the seeded rule is LAWSUIT_DRAFTED or a recorded client instruction, manual check on.
const DEFAULT = { minManageStage: "LAWSUIT_DRAFTED", allowOnClientInstruction: true, manualAgencyCheck: true } as const;
const OK = { ok: true };
const BLOCKED = { ok: false, code: "ENTRY_RULE" };

describe("agency entry rule (D4, T05)", () => {
  it("lets a case in at or after the minimum stage, in both phases", () => {
    for (const stage of ["LAWSUIT_DRAFTED", "WITH_ATTORNEY"] as const) {
      expect(entryVerdict(DEFAULT, { manageStage: stage, clientInstruction: false }, "PUBLISH")).toEqual(OK);
      expect(entryVerdict(DEFAULT, { manageStage: stage, clientInstruction: false }, "HANDOVER")).toEqual(OK);
    }
  });

  it("blocks a case before the minimum stage without a client instruction", () => {
    for (const stage of ["DRAFT", "ACTIVE", "REMINDED", "PRESUIT_DRAFTED", "PRESUIT_SENT"] as const) {
      expect(entryVerdict(DEFAULT, { manageStage: stage, clientInstruction: false }, "PUBLISH")).toEqual(BLOCKED);
      expect(entryVerdict(DEFAULT, { manageStage: stage, clientInstruction: false }, "HANDOVER")).toEqual(BLOCKED);
    }
  });

  it("never counts an exit stage (paid, written off, sold, legacy) as reached", () => {
    for (const stage of ["PAID", "WRITTEN_OFF", "SOLD", "LEGACY"] as const) {
      expect(entryVerdict({ ...DEFAULT, minManageStage: "ACTIVE" }, { manageStage: stage, clientInstruction: false }, "PUBLISH")).toEqual(BLOCKED);
    }
  });

  it("accepts a recorded client instruction only when the rule allows it", () => {
    expect(entryVerdict(DEFAULT, { manageStage: "ACTIVE", clientInstruction: true }, "HANDOVER")).toEqual(OK);
    expect(entryVerdict({ ...DEFAULT, allowOnClientInstruction: false }, { manageStage: "ACTIVE", clientInstruction: true }, "HANDOVER")).toEqual(BLOCKED);
  });

  it("with no minimum stage (null): publishing is allowed, handover is blocked even with an instruction", () => {
    const rule = { ...DEFAULT, minManageStage: null };
    expect(entryVerdict(rule, { manageStage: "DRAFT", clientInstruction: false }, "PUBLISH")).toEqual(OK);
    expect(entryVerdict(rule, { manageStage: "WITH_ATTORNEY", clientInstruction: true }, "HANDOVER")).toEqual(BLOCKED);
  });

  it("admits only an agency support approved by hand", () => {
    expect(agencyAdmitted("approved")).toBe(true);
    for (const s of ["pending", "suspended", null]) expect(agencyAdmitted(s)).toBe(false);
  });
});
