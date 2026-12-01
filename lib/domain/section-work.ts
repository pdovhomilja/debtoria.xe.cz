import type { CaseOrigin, CaseStatus, DealStatus, DealType, DisputeState, ManageStage, OfferStatus } from "@prisma/client";
import type { PanelModule } from "@/lib/config";

// U04: where a case stands in one panel section and what the owner does next there. Both are dictionary
// keys; `next` is null when the section has nothing for the owner to do on the case.
export type SectionFacts = {
  origin: CaseOrigin;
  manageStage: ManageStage;
  disputeState: DisputeState;
  collectionStatus: CaseStatus | null;
  offers: { type: DealType; status: OfferStatus; deals: { status: DealStatus }[] }[];
};
export type SectionWork = { stage: string; next: string | null };

// Live deals, the furthest first.
const LIVE: DealStatus[] = ["HANDING_OVER", "AGREED", "AWAITING_COUNTERPARTY", "NEGOTIATING"];
const COLLECTION_OVER: CaseStatus[] = ["RECOVERED", "SETTLED", "CLOSED", "CANCELLED", "UNRECOVERABLE", "EXPIRED_NO_BIDS"];
const FINISHED: ManageStage[] = ["PAID", "WRITTEN_OFF", "SOLD", "LEGACY"];

const next = (k: string) => `panel.work.next.${k}`;

function liveDeal(c: SectionFacts, type: DealType): DealStatus | undefined {
  const statuses = c.offers.filter((o) => o.type === type).flatMap((o) => o.deals.map((d) => d.status));
  return LIVE.find((s) => statuses.includes(s));
}

// The offer's deal, else the published offer; null when the case has neither in this section.
function marketplace(c: SectionFacts, type: DealType, module: "collect" | "sell"): SectionWork | null {
  const deal = liveDeal(c, type);
  if (deal) return { stage: `panel.deal.status.${deal}`, next: next(deal === "AGREED" || deal === "HANDING_OVER" ? "handover" : "agreeTerms") };
  if (c.offers.some((o) => o.type === type && o.status === "PUBLISHED")) {
    return { stage: `panel.work.${module}.published`, next: next(module === "collect" ? "compareProposals" : "reviewBids") };
  }
  return null;
}

export function sectionWork(module: PanelModule, c: SectionFacts): SectionWork {
  const finished = FINISHED.includes(c.manageStage);
  const mandate = c.collectionStatus !== null && !COLLECTION_OVER.includes(c.collectionStatus) && c.origin !== "LEGACY";
  if (module === "manage") {
    return { stage: `panel.card.manageStage.${c.manageStage}`, next: finished ? null : next(c.disputeState === "DISPUTED" ? "dispute" : c.manageStage) };
  }
  if (module === "collect") {
    if (c.collectionStatus) return { stage: `common.status.${c.collectionStatus}`, next: mandate ? next("followAgency") : null };
    return marketplace(c, "COLLECT", "collect") ?? { stage: "panel.work.collect.notStarted", next: finished ? null : next("searchAgency") };
  }
  return (
    marketplace(c, "SELL", "sell") ?? {
      stage: c.origin === "PURCHASED" ? "panel.work.sell.purchased" : "panel.work.sell.notOffered",
      next: finished || mandate ? null : next("offerForSale"),
    }
  );
}
