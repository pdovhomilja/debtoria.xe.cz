import { describe, expect, it } from "vitest";
import { approvalStep, assertDealTransition, DealTransitionError, dealTransitions } from "@/lib/domain/deal-machine";
import { orgPseudonym, termsHash, type DealTerms } from "@/lib/domain/deal-terms";

describe("deal-machine (spec §6)", () => {
  it("goes NEGOTIATING → AWAITING_COUNTERPARTY → AGREED, and back to NEGOTIATING on a new version", () => {
    expect(() => assertDealTransition("NEGOTIATING", "AWAITING_COUNTERPARTY")).not.toThrow();
    expect(() => assertDealTransition("AWAITING_COUNTERPARTY", "AGREED")).not.toThrow();
    expect(() => assertDealTransition("AWAITING_COUNTERPARTY", "NEGOTIATING")).not.toThrow();
  });

  it("never agrees without a first approval, and never reopens a closed or agreed deal", () => {
    expect(() => assertDealTransition("NEGOTIATING", "AGREED")).toThrow(DealTransitionError);
    expect(() => assertDealTransition("AGREED", "NEGOTIATING")).toThrow(DealTransitionError);
    for (const closed of ["REJECTED", "WITHDRAWN", "EXPIRED", "CANCELLED", "HANDED_OVER"] as const) {
      expect(dealTransitions[closed]).toEqual([]);
    }
  });

  it("only cancels after agreement; reject, withdraw and expire only before it", () => {
    expect(() => assertDealTransition("AGREED", "CANCELLED")).not.toThrow();
    expect(() => assertDealTransition("AGREED", "REJECTED")).toThrow(DealTransitionError);
    expect(() => assertDealTransition("NEGOTIATING", "CANCELLED")).toThrow(DealTransitionError);
  });

  it("tells a first approval from the final one and from a repeat", () => {
    expect(approvalStep([], "OWNER")).toBe("FIRST");
    expect(approvalStep(["COUNTERPARTY"], "OWNER")).toBe("FINAL");
    expect(approvalStep(["OWNER"], "OWNER")).toBe("ALREADY_APPROVED");
  });
});

const terms: DealTerms = {
  type: "SELL",
  case: { id: "c1", reference: "CZ-1", balance: "400000.00", currency: "CZK" },
  parties: { owner: { orgId: "o1", legalName: "A s.r.o." }, counterparty: { orgId: "o2", legalName: "B s.r.o." } },
  price: { amount: "250000.00", currency: "CZK" },
  collection: null,
  packageDocVersionIds: ["d1", "d2"],
  conditions: ["PACKAGE_HANDED_OVER"],
  documentVersionIds: [],
  feeScheduleVersionId: "fs1",
  payers: [{ side: "OWNER", orgId: "o1", amount: "1000.00", currency: "CZK" }],
};

describe("deal-terms", () => {
  it("hashes the canonical JSON: key order does not matter, any value does", () => {
    const reordered = Object.fromEntries(Object.entries(terms).reverse()) as DealTerms;
    expect(termsHash(reordered)).toBe(termsHash(terms));
    expect(termsHash(terms)).toMatch(/^[0-9a-f]{64}$/);
    expect(termsHash({ ...terms, case: { ...terms.case, balance: "399999.99" } })).not.toBe(termsHash(terms));
    expect(termsHash({ ...terms, packageDocVersionIds: ["d1"] })).not.toBe(termsHash(terms));
  });

  it("names a firm by a stable pseudonym that does not contain its ID", () => {
    expect(orgPseudonym("org-123")).toMatch(/^ID-[0-9A-F]{6}$/);
    expect(orgPseudonym("org-123")).toBe(orgPseudonym("org-123"));
    expect(orgPseudonym("org-124")).not.toBe(orgPseudonym("org-123"));
  });
});
