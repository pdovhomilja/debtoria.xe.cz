import { describe, expect, it } from "vitest";
import { sectionWork, type SectionFacts } from "@/lib/domain/section-work";

const base: SectionFacts = { origin: "MANUAL", manageStage: "ACTIVE", disputeState: "NONE", collectionStatus: null, offers: [] };
const withOffer = (type: "COLLECT" | "SELL", status: "DRAFT" | "PUBLISHED" | "CLOSED", deals: SectionFacts["offers"][number]["deals"] = []): SectionFacts => ({
  ...base,
  offers: [{ type, status, deals }],
});

describe("sectionWork: stage and next step of a case in each panel section (U04)", () => {
  it.each([
    ["DRAFT", "panel.work.next.DRAFT"],
    ["REMINDED", "panel.work.next.REMINDED"],
    ["LAWSUIT_DRAFTED", "panel.work.next.LAWSUIT_DRAFTED"],
    ["WITH_ATTORNEY", "panel.work.next.WITH_ATTORNEY"],
    ["PAID", null],
    ["WRITTEN_OFF", null],
    ["SOLD", null],
    ["LEGACY", null],
  ] as const)("SPRAVOVAT %s → next %s", (manageStage, next) => {
    expect(sectionWork("manage", { ...base, manageStage })).toEqual({ stage: `panel.card.manageStage.${manageStage}`, next });
  });

  it("SPRAVOVAT: a disputed case waits for the dispute, not the next escalation", () => {
    expect(sectionWork("manage", { ...base, manageStage: "REMINDED", disputeState: "DISPUTED" })).toEqual({
      stage: "panel.card.manageStage.REMINDED",
      next: "panel.work.next.dispute",
    });
  });

  it("VYMÁHAT walks from no offer to the agency's work", () => {
    expect(sectionWork("collect", base)).toEqual({ stage: "panel.work.collect.notStarted", next: "panel.work.next.searchAgency" });
    expect(sectionWork("collect", withOffer("COLLECT", "PUBLISHED"))).toEqual({ stage: "panel.work.collect.published", next: "panel.work.next.compareProposals" });
    expect(sectionWork("collect", withOffer("COLLECT", "PUBLISHED", [{ status: "REJECTED" }, { status: "AWAITING_COUNTERPARTY" }]))).toEqual({
      stage: "panel.deal.status.AWAITING_COUNTERPARTY",
      next: "panel.work.next.agreeTerms",
    });
    expect(sectionWork("collect", withOffer("COLLECT", "PUBLISHED", [{ status: "NEGOTIATING" }, { status: "HANDING_OVER" }]))).toEqual({
      stage: "panel.deal.status.HANDING_OVER",
      next: "panel.work.next.handover",
    });
    expect(sectionWork("collect", { ...withOffer("COLLECT", "PUBLISHED", [{ status: "HANDED_OVER" }]), collectionStatus: "AWARDED" })).toEqual({
      stage: "common.status.AWARDED",
      next: "panel.work.next.followAgency",
    });
  });

  it("VYMÁHAT: a closed collection, a legacy case or a finished case has no next step; a SELL offer is not collection", () => {
    expect(sectionWork("collect", { ...base, collectionStatus: "RECOVERED" })).toEqual({ stage: "common.status.RECOVERED", next: null });
    expect(sectionWork("collect", { ...base, origin: "LEGACY", manageStage: "LEGACY", collectionStatus: "IN_COLLECTION" })).toEqual({ stage: "common.status.IN_COLLECTION", next: null });
    expect(sectionWork("collect", { ...base, manageStage: "PAID" })).toEqual({ stage: "panel.work.collect.notStarted", next: null });
    expect(sectionWork("collect", withOffer("SELL", "PUBLISHED"))).toEqual({ stage: "panel.work.collect.notStarted", next: "panel.work.next.searchAgency" });
    expect(sectionWork("collect", withOffer("COLLECT", "CLOSED"))).toEqual({ stage: "panel.work.collect.notStarted", next: "panel.work.next.searchAgency" });
  });

  it("PRODAT walks from not offered to the buyer's deal", () => {
    expect(sectionWork("sell", base)).toEqual({ stage: "panel.work.sell.notOffered", next: "panel.work.next.offerForSale" });
    expect(sectionWork("sell", withOffer("SELL", "PUBLISHED"))).toEqual({ stage: "panel.work.sell.published", next: "panel.work.next.reviewBids" });
    expect(sectionWork("sell", withOffer("SELL", "PUBLISHED", [{ status: "NEGOTIATING" }]))).toEqual({ stage: "panel.deal.status.NEGOTIATING", next: "panel.work.next.agreeTerms" });
    expect(sectionWork("sell", withOffer("SELL", "PUBLISHED", [{ status: "AGREED" }]))).toEqual({ stage: "panel.deal.status.AGREED", next: "panel.work.next.handover" });
    expect(sectionWork("sell", { ...base, origin: "PURCHASED" })).toEqual({ stage: "panel.work.sell.purchased", next: "panel.work.next.offerForSale" });
  });

  it("PRODAT: no sale step while an agency holds the mandate or once the case is finished", () => {
    expect(sectionWork("sell", { ...base, collectionStatus: "AWARDED" })).toEqual({ stage: "panel.work.sell.notOffered", next: null });
    expect(sectionWork("sell", { ...base, collectionStatus: "CLOSED" })).toEqual({ stage: "panel.work.sell.notOffered", next: "panel.work.next.offerForSale" });
    expect(sectionWork("sell", { ...base, manageStage: "WRITTEN_OFF" })).toEqual({ stage: "panel.work.sell.notOffered", next: null });
  });
});
