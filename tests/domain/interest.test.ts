import { describe, expect, it } from "vitest";
import { calculateInterest, type InterestInput } from "@/lib/domain/interest";

// NV 351/2013 + OZ § 1932 (spec §10), amounts in haléře. Rates are invented and labelled TEST.
const base: InterestInput = {
  mode: "CONTRACTUAL",
  contractual: { ratePct: "10.00", source: "TEST smlouva čl. 5" },
  items: [{ id: "i1", sourceId: "INV-1", principal: 40_000_000, dueDate: "2026-11-01" }],
  payments: [],
  order: "BUSINESS",
  debtorKind: "BUSINESS",
  recoveryCosts: false,
  rates: [],
  asOf: "2026-11-11",
};

describe("late interest (spec §10)", () => {
  it("T26 vector: 400 000 × 10 % × 10 days / 365 → 1 095,89 Kč", () => {
    const r = calculateInterest(base);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.items[0]).toMatchObject({ delayFrom: "2026-11-02", days: 10, interest: 109_589 });
    expect(r.balance).toMatchObject({ lateInterest: 109_589, principal: 40_000_000, total: 40_109_589 });
  });
});

// F1 (spec §3.10): four invoices of 100 000 Kč. TEST repo rates: H1 2026 3,50 %, H2 2026 4,00 %.
const F1_ITEMS = [
  { id: "1", sourceId: "F1-1", principal: 10_000_000, dueDate: "2026-06-29" },
  { id: "2", sourceId: "F1-2", principal: 10_000_000, dueDate: "2026-07-27" },
  { id: "3", sourceId: "F1-3", principal: 10_000_000, dueDate: "2026-08-31" },
  { id: "4", sourceId: "F1-4", principal: 10_000_000, dueDate: "2026-09-28" },
];
const TEST_RATES = [
  { validFrom: "2026-01-01", ratePct: "3.50", sourceUrl: "https://example.test/TEST-H1" },
  { validFrom: "2026-07-01", ratePct: "4.00", sourceUrl: "https://example.test/TEST-H2" },
];
const f1: InterestInput = { ...base, mode: "STATUTORY", contractual: null, items: F1_ITEMS, rates: TEST_RATES, asOf: "2026-11-30" };

describe("statutory rate: repo rate of the half-year the delay began in + 8 (NV 351/2013 § 2)", () => {
  it("F1: item 1 (delay from 30. 6.) uses H1, items 2–4 use H2; days count to the calculation date inclusive", () => {
    const r = calculateInterest(f1);
    if (!r.ok) throw new Error(r.code);
    expect(r.items.map((i) => [i.rate?.validFrom, i.rate?.ratePct, i.days, i.interest])).toEqual([
      ["2026-01-01", "11.50", 154, 485_205],
      ["2026-07-01", "12.00", 126, 414_247],
      ["2026-07-01", "12.00", 91, 299_178],
      ["2026-07-01", "12.00", 63, 207_123],
    ]);
    expect(r.items[0].rate).toMatchObject({ repoPct: "3.50", source: "https://example.test/TEST-H1" });
    expect(r.balance.lateInterest).toBe(485_205 + 414_247 + 299_178 + 207_123);
  });

  it("the 1. 7. row missing → items 2–4 MISSING_REPO_RATE with no number, item 1 keeps its own", () => {
    const r = calculateInterest({ ...f1, rates: [TEST_RATES[0]] });
    expect(r).toMatchObject({ ok: false, code: "MISSING_REPO_RATE", dates: ["2026-07-01"] });
    expect(r.items.map((i) => [i.missingRate, i.interest])).toEqual([
      [null, 485_205],
      ["2026-07-01", 0],
      ["2026-07-01", 0],
      ["2026-07-01", 0],
    ]);
    expect("balance" in r).toBe(false);
  });

  it("a missing rate with a payment on the case → no item shows a number (the payment covers all items)", () => {
    const r = calculateInterest({ ...f1, rates: [TEST_RATES[0]], payments: [{ paidOn: "2026-10-01", amount: 100 }] });
    expect(r.ok).toBe(false);
    expect(r.items.every((i) => i.missingRate === "2026-07-01" && i.interest === 0)).toBe(true);
  });

  it("not yet due → no delay, no interest", () => {
    const r = calculateInterest({ ...f1, asOf: "2026-06-29" });
    if (!r.ok) throw new Error(r.code);
    expect(r.items[0]).toMatchObject({ days: 0, interest: 0, segments: [] });
  });

  it("mode NONE → no interest and no rate needed", () => {
    const r = calculateInterest({ ...f1, mode: "NONE", rates: [] });
    expect(r.ok && r.balance).toMatchObject({ lateInterest: 0, principal: 40_000_000 });
  });
});

describe("a partial payment changes the segment", () => {
  const pay = { paidOn: "2026-11-06", amount: 10_000_000 };

  it("PRINCIPAL_ONLY: 5 days on 400 000, then 5 days on 300 000 at 10 % → 958,90", () => {
    const r = calculateInterest({ ...base, order: "PRINCIPAL_ONLY", payments: [pay] });
    if (!r.ok) throw new Error(r.code);
    expect(r.items[0].segments).toEqual([
      { from: "2026-11-02", to: "2026-11-06", principal: 40_000_000, days: 5 },
      { from: "2026-11-07", to: "2026-11-11", principal: 30_000_000, days: 5 },
    ]);
    expect(r.items[0].interest).toBe(95_890);
    expect(r.balance).toMatchObject({ principal: 30_000_000, lateInterest: 95_890 });
  });

  it("§ 1932(1): the payment covers interest so far (547,95) first, the rest reduces principal", () => {
    const r = calculateInterest({ ...base, payments: [pay] });
    if (!r.ok) throw new Error(r.code);
    expect(r.items[0].segments[1]).toMatchObject({ principal: 30_054_795, days: 5 });
    // accrued 547,945… + 411,709… = 959,65 in total, 547,95 of it paid.
    expect(r.items[0].interest).toBe(95_965);
    expect(r.balance).toMatchObject({ principal: 30_054_795, lateInterest: 41_170 });
  });
});

describe("§ 3 NV 351/2013: 1 200 Kč per item, only between businesses and only when ticked", () => {
  it("BUSINESS + ticked → 1 200 Kč per item in delay", () => {
    const r = calculateInterest({ ...f1, mode: "NONE", recoveryCosts: true, asOf: "2026-08-15" });
    expect(r.ok && [r.items.map((i) => i.costs), r.balance.costs]).toEqual([[120_000, 120_000, 0, 0], 240_000]);
  });

  it("off for CONSUMER even when ticked; off by default", () => {
    const consumer = calculateInterest({ ...f1, mode: "NONE", recoveryCosts: true, debtorKind: "CONSUMER" });
    expect(consumer.ok && consumer.balance.costs).toBe(0);
    const unticked = calculateInterest({ ...f1, mode: "NONE" });
    expect(unticked.ok && unticked.balance.costs).toBe(0);
  });
});

describe("balance after payments (§ 1932)", () => {
  it("T26 vector: interest NONE, payment 50 000 → principal 350 000,00", () => {
    const r = calculateInterest({ ...f1, mode: "NONE", payments: [{ paidOn: "2026-11-20", amount: 5_000_000 }] });
    expect(r.ok && r.balance).toEqual({ costs: 0, lateInterest: 0, interest: 0, principal: 35_000_000, total: 35_000_000, overpaid: 0 });
  });

  it("the sum above everything owed is overpaid", () => {
    const r = calculateInterest({ ...f1, mode: "NONE", payments: [{ paidOn: "2026-11-20", amount: 40_000_001 }] });
    expect(r.ok && [r.balance.total, r.balance.overpaid]).toEqual([0, 1]);
  });
});
