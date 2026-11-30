import { describe, expect, it } from "vitest";
import { allocate, ZERO } from "@/lib/domain/allocation";
import { balance, toHalere } from "@/lib/domain/balance";

// OZ § 1932 (spec §10 rule 5), amounts in haléře. Outstanding: costs 1 200, late interest 3 000,
// interest 2 000, principal 100 000 Kč.
const owed = { costs: 120_000, lateInterest: 300_000, interest: 200_000, principal: 10_000_000 };

describe("allocate a debtor payment (§ 1932)", () => {
  it("§ 1932(1) BUSINESS: costs, then late interest, then interest, then principal", () => {
    // 5 000 Kč: 1 200 costs + 3 000 late interest + 800 of the interest; principal untouched.
    expect(allocate(owed, 500_000, "BUSINESS")).toEqual({
      applied: { costs: 120_000, lateInterest: 300_000, interest: 80_000, principal: 0 },
      outstanding: { costs: 0, lateInterest: 0, interest: 120_000, principal: 10_000_000 },
      unapplied: 0,
    });
  });

  it("§ 1932(2) CONSUMER: costs, then principal, then interest, then late interest", () => {
    // 5 000 Kč: 1 200 costs + 3 800 of the principal; interest and late interest untouched.
    expect(allocate(owed, 500_000, "CONSUMER")).toEqual({
      applied: { costs: 120_000, lateInterest: 0, interest: 0, principal: 380_000 },
      outstanding: { costs: 0, lateInterest: 300_000, interest: 200_000, principal: 9_620_000 },
      unapplied: 0,
    });
    // 101 300 Kč: costs, the whole principal, then 100 of the interest.
    expect(allocate(owed, 10_130_000, "CONSUMER").outstanding).toEqual({ costs: 0, lateInterest: 300_000, interest: 190_000, principal: 0 });
  });

  it("PRINCIPAL_ONLY: the whole payment goes to principal, anything above it stays unapplied", () => {
    expect(allocate(owed, 500_000, "PRINCIPAL_ONLY").outstanding).toEqual({ ...owed, principal: 9_500_000 });
    expect(allocate(owed, 10_100_000, "PRINCIPAL_ONLY")).toEqual({
      applied: { costs: 0, lateInterest: 0, interest: 0, principal: 10_000_000 },
      outstanding: { ...owed, principal: 0 },
      unapplied: 100_000,
    });
  });

  it("more than everything owed: all buckets 0, the rest unapplied (overpayment)", () => {
    expect(allocate(owed, 11_000_000, "BUSINESS")).toEqual({
      applied: owed,
      outstanding: { costs: 0, lateInterest: 0, interest: 0, principal: 0 },
      unapplied: 380_000,
    });
  });
});

describe("balance(): what is still owed after the payments, in order", () => {
  it("F1, interest NONE, one payment of 50 000 Kč → principal 350 000,00 (T26 vector)", () => {
    expect(balance({ owed: { ...ZERO, principal: toHalere("400000.00") }, payments: [toHalere("50000")], order: "BUSINESS" })).toEqual({
      costs: 0,
      lateInterest: 0,
      interest: 0,
      principal: 35_000_000,
      total: 35_000_000,
      overpaid: 0,
    });
  });

  it("payments apply one after another; the sum above the total is overpaid", () => {
    const b = balance({ owed: { ...owed }, payments: [500_000, 10_000_000, 120_000], order: "BUSINESS" });
    // 1st covers costs + late interest + 800 interest; 2nd the remaining 1 200 interest + 98 800 principal; 3rd the last 1 200.
    expect(b).toEqual({ costs: 0, lateInterest: 0, interest: 0, principal: 0, total: 0, overpaid: 0 });
    expect(balance({ owed: { ...owed }, payments: [10_620_000, 1], order: "CONSUMER" }).overpaid).toBe(1);
  });

  it("toHalere reads Decimal strings exactly, without floats", () => {
    expect(toHalere("100000")).toBe(10_000_000);
    expect(toHalere("0.1")).toBe(10);
    expect(toHalere("1095.89")).toBe(109_589);
    expect(toHalere("0.07")).toBe(7);
  });
});
