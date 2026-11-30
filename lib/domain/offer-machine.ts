import type { OfferStatus } from "@prisma/client";

// Spec §6: Offer DRAFT → PUBLISHED → CLOSED (a draft may also be dropped straight to CLOSED).
export const offerTransitions: Record<OfferStatus, OfferStatus[]> = {
  DRAFT: ["PUBLISHED", "CLOSED"],
  PUBLISHED: ["CLOSED"],
  CLOSED: [],
};

export class OfferTransitionError extends Error {
  from: OfferStatus;
  to: OfferStatus;

  constructor(from: OfferStatus, to: OfferStatus) {
    super(`Illegal offer status transition: ${from} -> ${to}`);
    this.name = "OfferTransitionError";
    this.from = from;
    this.to = to;
  }
}

export function assertOfferTransition(from: OfferStatus, to: OfferStatus): void {
  if (!offerTransitions[from].includes(to)) {
    throw new OfferTransitionError(from, to);
  }
}
