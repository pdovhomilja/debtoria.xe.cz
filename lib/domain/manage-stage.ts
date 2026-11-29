import type { ManageStage } from "@prisma/client";

// SPRAVOVAT stage of a case (spec §6). PAID, WRITTEN_OFF and SOLD end the work on a case; LEGACY marks the
// demo cases from before v1, which only the old status flow moves.
const EXITS: ManageStage[] = ["PAID", "WRITTEN_OFF", "SOLD"];

export const manageTransitions: Record<ManageStage, ManageStage[]> = {
  DRAFT: ["ACTIVE"],
  ACTIVE: ["REMINDED", ...EXITS],
  REMINDED: ["PRESUIT_DRAFTED", ...EXITS],
  PRESUIT_DRAFTED: ["PRESUIT_SENT", ...EXITS],
  PRESUIT_SENT: ["LAWSUIT_DRAFTED", ...EXITS],
  LAWSUIT_DRAFTED: ["WITH_ATTORNEY", ...EXITS],
  WITH_ATTORNEY: EXITS,
  PAID: [],
  WRITTEN_OFF: [],
  SOLD: [],
  LEGACY: [],
};

export class ManageTransitionError extends Error {
  from: ManageStage;
  to: ManageStage;

  constructor(from: ManageStage, to: ManageStage) {
    super(`Illegal manage stage transition: ${from} -> ${to}`);
    this.name = "ManageTransitionError";
    this.from = from;
    this.to = to;
  }
}

export function assertManageTransition(from: ManageStage, to: ManageStage): void {
  if (!manageTransitions[from].includes(to)) throw new ManageTransitionError(from, to);
}
