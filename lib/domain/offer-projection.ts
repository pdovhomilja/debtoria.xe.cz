import { z } from "zod";
import type { DealType, DebtorKind, DisputeState, EvidenceLevel } from "@prisma/client";
import { amountBand } from "./listing-view";

// U0 (spec §7, T07): what a marketplace participant may see about an offer. Built by whitelist:
// no names, IČ, addresses, file names, document IDs, case IDs or references.

const DAY = 24 * 60 * 60 * 1000;

export const OfferSummary = z.object({
  amountBand: z.enum(["<10k", "10k-50k", "50k-250k", ">250k"]),
  currency: z.string(),
  ageDays: z.number().int().nullable(), // stored: days past the due date at publishing (negative = not yet due); view: overdue days, never below 0
  claimType: z.enum(["BUSINESS", "CONSUMER"]),
  district: z.string().nullable(),
  disputeState: z.enum(["NONE", "DISPUTED", "RESUMED"]),
  evidenceLevel: z.enum(["CLAIMED", "DOCUMENTED", "DISPUTED", "TITLE"]),
});
export type OfferSummary = z.infer<typeof OfferSummary>;

export function buildOfferSummary(
  c: {
    amount: string;
    currency: string;
    dueDate: Date | null;
    debtorKind: DebtorKind;
    debtorAddress: unknown;
    disputeState: DisputeState;
    evidenceCount: number;
  },
  now: Date,
): { summary: OfferSummary; evidenceLevel: EvidenceLevel } {
  // TITLE (a judgment) is not derivable from case data yet; the owner's label arrives with D01.
  const evidenceLevel: EvidenceLevel = c.disputeState === "DISPUTED" ? "DISPUTED" : c.evidenceCount > 0 ? "DOCUMENTED" : "CLAIMED";
  // District only: a city or street can be finer than a district, so there is no fallback.
  const district = (c.debtorAddress as { district?: unknown } | null)?.district;
  return {
    evidenceLevel,
    summary: {
      amountBand: amountBand(c.amount),
      currency: c.currency,
      ageDays: c.dueDate ? Math.floor((now.getTime() - c.dueDate.getTime()) / DAY) : null,
      claimType: c.debtorKind,
      district: typeof district === "string" && district.trim() ? district.trim() : null,
      disputeState: c.disputeState,
      evidenceLevel,
    },
  };
}

export type OfferView = {
  id: string;
  type: DealType;
  publishedAt: Date | null;
  own: boolean; // the viewer's firm owns the case
  interested: boolean; // the viewer's firm already has a channel
  summary: OfferSummary;
};

// The stored summary passes the whitelist again on every read (zod drops unknown keys).
export function projectOffer(
  row: { id: string; type: DealType; publishedAt: Date | null; summary: unknown; case: { ownerOrgId: string } },
  viewer: { viewerOrgId: string; interested: boolean },
  now: Date,
): OfferView {
  const summary = OfferSummary.parse(row.summary);
  const aged = summary.ageDays === null || !row.publishedAt ? 0 : Math.floor((now.getTime() - row.publishedAt.getTime()) / DAY);
  return {
    id: row.id,
    type: row.type,
    publishedAt: row.publishedAt,
    own: row.case.ownerOrgId === viewer.viewerOrgId,
    interested: viewer.interested,
    summary: { ...summary, ageDays: summary.ageDays === null ? null : Math.max(0, summary.ageDays + aged) },
  };
}
