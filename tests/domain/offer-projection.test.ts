import { describe, expect, it } from "vitest";
import { buildOfferSummary, projectOffer } from "@/lib/domain/offer-projection";

const f1 = {
  amount: "400000.00",
  currency: "CZK",
  dueDate: new Date("2026-06-29T00:00:00Z"),
  debtorKind: "BUSINESS" as const,
  debtorAddress: { street: "Sentinelová 12", city: "Řevnice", district: "Praha-západ" },
  disputeState: "NONE" as const,
  evidenceCount: 1,
};
const now = new Date("2026-07-09T12:00:00Z");

describe("buildOfferSummary: the U0 whitelist", () => {
  it("keeps band, age, claim type, district, dispute state and evidence level, and nothing else", () => {
    expect(buildOfferSummary(f1, now)).toEqual({
      evidenceLevel: "DOCUMENTED",
      summary: {
        amountBand: ">250k",
        currency: "CZK",
        ageDays: 10,
        claimType: "BUSINESS",
        district: "Praha-západ",
        disputeState: "NONE",
        evidenceLevel: "DOCUMENTED",
      },
    });
  });

  it("never falls back to the city or street when no district is recorded", () => {
    const { summary } = buildOfferSummary({ ...f1, debtorAddress: { city: "Řevnice" } }, now);
    expect(summary.district).toBeNull();
  });

  it("labels a disputed claim DISPUTED and a claim without evidence CLAIMED; no due date or not yet due means no age", () => {
    expect(buildOfferSummary({ ...f1, disputeState: "DISPUTED" }, now).evidenceLevel).toBe("DISPUTED");
    expect(buildOfferSummary({ ...f1, evidenceCount: 0 }, now).evidenceLevel).toBe("CLAIMED");
    expect(buildOfferSummary({ ...f1, dueDate: null }, now).summary.ageDays).toBeNull();
    expect(buildOfferSummary({ ...f1, dueDate: new Date("2026-08-01") }, now).summary.ageDays).toBe(0);
  });
});

describe("projectOffer: what a counterparty receives", () => {
  it("drops any key that is not in the whitelist, even if it got into the stored summary, and ages the claim", () => {
    const stored = { ...buildOfferSummary(f1, now).summary, debtorName: "Dlužník D s.r.o.", caseId: "c1" };
    const view = projectOffer(
      { id: "o1", type: "SELL", publishedAt: now, summary: stored, case: { ownerOrgId: "org-a" } },
      { viewerOrgId: "org-b", interested: false },
      new Date("2026-07-19T12:00:00Z"),
    );
    expect(view).toEqual({
      id: "o1",
      type: "SELL",
      publishedAt: now,
      own: false,
      interested: false,
      summary: { ...buildOfferSummary(f1, now).summary, ageDays: 20 },
    });
  });
});
