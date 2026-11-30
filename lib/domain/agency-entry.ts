import type { ManageStage } from "@prisma/client";

// D4 agency entry (spec §9, O8, T05): when a case may go to an agency. Checked when the owner
// publishes the COLLECT offer and again at handover. Pure: the caller loads the rule (Config.d4).

export type EntryRule = { minManageStage: "LAWSUIT_DRAFTED" | "ACTIVE" | null; allowOnClientInstruction: boolean };
export type EntryVerdict = { ok: true } | { ok: false; code: "ENTRY_RULE" };

// The SPRAVOVAT path in order. Exits (PAID, WRITTEN_OFF, SOLD, LEGACY) are not on it and never count as reached.
const PATH: ManageStage[] = ["DRAFT", "ACTIVE", "REMINDED", "PRESUIT_DRAFTED", "PRESUIT_SENT", "LAWSUIT_DRAFTED", "WITH_ATTORNEY"];

export function entryVerdict(
  rule: EntryRule,
  c: { manageStage: ManageStage; clientInstruction: boolean },
  phase: "PUBLISH" | "HANDOVER",
): EntryVerdict {
  // No minimum stage decided: the offer may be published, nothing is handed over ("při nejasnosti nepředat").
  if (rule.minManageStage === null) return phase === "PUBLISH" ? { ok: true } : { ok: false, code: "ENTRY_RULE" };
  const at = PATH.indexOf(c.manageStage);
  const stageReached = at >= 0 && at >= PATH.indexOf(rule.minManageStage);
  return stageReached || (rule.allowOnClientInstruction && c.clientInstruction) ? { ok: true } : { ok: false, code: "ENTRY_RULE" };
}

// Agency vetting: only an agency support approved by hand (Agency.status) sees COLLECT offers and
// takes over cases. D4 manualAgencyCheck has no automatic alternative in v1, so it relaxes nothing.
export function agencyAdmitted(status: string | null | undefined): boolean {
  return status === "approved";
}
