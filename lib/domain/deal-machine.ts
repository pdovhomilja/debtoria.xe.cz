import type { DealSide, DealStatus } from "@prisma/client";

// Spec §6 Deal. A new version sends AWAITING_COUNTERPARTY back to NEGOTIATING (earlier approvals
// no longer count). Reject, withdraw and expire only before AGREED; after it only support cancels.
export const dealTransitions: Record<DealStatus, DealStatus[]> = {
  NEGOTIATING: ["AWAITING_COUNTERPARTY", "REJECTED", "WITHDRAWN", "EXPIRED"],
  AWAITING_COUNTERPARTY: ["NEGOTIATING", "AGREED", "REJECTED", "WITHDRAWN", "EXPIRED"],
  AGREED: ["HANDING_OVER", "CANCELLED"],
  HANDING_OVER: ["HANDED_OVER", "CANCELLED"],
  HANDED_OVER: [],
  REJECTED: [],
  WITHDRAWN: [],
  EXPIRED: [],
  CANCELLED: [],
};

// The deal badge from the reader's side (U10): AWAITING_COUNTERPARTY means one side approved the
// current version, so the reader who has not approved it yet is the one who must act.
export function dealStatusKey(status: DealStatus, approvedByReader: boolean): DealStatus | "AWAITING_YOU" {
  return status === "AWAITING_COUNTERPARTY" && !approvedByReader ? "AWAITING_YOU" : status;
}

// Statuses in which the terms can still change and be approved.
export const OPEN_DEAL: DealStatus[] = ["NEGOTIATING", "AWAITING_COUNTERPARTY"];

export class DealTransitionError extends Error {
  from: DealStatus;
  to: DealStatus;

  constructor(from: DealStatus, to: DealStatus) {
    super(`Illegal deal status transition: ${from} -> ${to}`);
    this.name = "DealTransitionError";
    this.from = from;
    this.to = to;
  }
}

export function assertDealTransition(from: DealStatus, to: DealStatus): void {
  if (!dealTransitions[from].includes(to)) {
    throw new DealTransitionError(from, to);
  }
}

// What one side's approval of the current version is, given the sides that already approved it.
// FINAL is the second side: that commit (AGREED, fee, commitment) is A16's confirmDeal.
export function approvalStep(approvedSides: DealSide[], side: DealSide): "FIRST" | "FINAL" | "ALREADY_APPROVED" {
  if (approvedSides.includes(side)) return "ALREADY_APPROVED";
  return approvedSides.length === 0 ? "FIRST" : "FINAL";
}
