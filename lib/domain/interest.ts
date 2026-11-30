import { allocate, type AllocationOrder } from "@/lib/domain/allocation";
import type { Balance } from "@/lib/domain/balance";

// Late interest per claim item (NV 351/2013 Sb., OZ § 1968–1970, spec §10). Pure; money in haléře,
// rates in hundredths of a percent, dates as YYYY-MM-DD. Interest is accrued exactly (BigInt) and
// rounded half-up to 0,01 Kč only once, on the item's total.

export type InterestMode = "NONE" | "STATUTORY" | "CONTRACTUAL";

export type InterestInput = {
  mode: InterestMode;
  contractual: { ratePct: string; source: string } | null;
  // dueDate null (a legacy case without one) = never in delay.
  items: { id: string; sourceId: string | null; principal: number; dueDate: string | null }[];
  payments: { paidOn: string; amount: number }[];
  order: AllocationOrder;
  debtorKind: "BUSINESS" | "CONSUMER";
  recoveryCosts: boolean;
  rates: { validFrom: string; ratePct: string; sourceUrl: string }[];
  asOf: string;
  basis?: number;
};

export type Segment = { from: string; to: string; principal: number; days: number };

export type ItemInterest = {
  itemId: string;
  sourceId: string | null;
  principal: number;
  dueDate: string | null;
  delayFrom: string | null;
  // ratePct = the yearly rate used (repo + 8 for STATUTORY); repoPct/validFrom only for STATUTORY.
  rate: { ratePct: string; repoPct: string | null; validFrom: string | null; source: string } | null;
  missingRate: string | null;
  days: number;
  segments: Segment[];
  interest: number;
  costs: number;
};

export type InterestResult =
  | { ok: true; basis: number; items: ItemInterest[]; balance: Balance }
  | { ok: false; code: "MISSING_REPO_RATE"; dates: string[]; basis: number; items: ItemInterest[] };

const DAY = 86_400_000;
const STATUTORY_MARGIN = 800; // + 8 percentage points (NV 351/2013 § 2(1))
// NV 351/2013 § 3: the minimum recovery amount per claim between businesses, 1 200 Kč. A law constant, not a price.
const SECTION_3_MINIMUM = 120_000;

const ms = (d: string) => Date.parse(`${d}T00:00:00Z`);
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => iso(ms(d) + n * DAY);
const daysBetween = (from: string, to: string) => Math.round((ms(to) - ms(from)) / DAY);
const hundredths = (pct: string) => {
  const [w, f = ""] = pct.split(".");
  return Number(w) * 100 + Number(f.padEnd(2, "0").slice(0, 2));
};
const pct = (h: number) => `${Math.trunc(h / 100)}.${String(h % 100).padStart(2, "0")}`;
const halfUp = (num: bigint, den: bigint) => Number((BigInt(2) * num + den) / (BigInt(2) * den));

// 1 January or 1 July of the half-year the delay began in (NV 351/2013 § 2(1)).
export function halfYearStart(d: string): string {
  return `${d.slice(0, 4)}-${Number(d.slice(5, 7)) <= 6 ? "01" : "07"}-01`;
}

type State = ItemInterest & { rateH: number; left: number; accruedNum: bigint; through: string | null; paidInterest: number; paidCosts: number };

export function calculateInterest(input: InterestInput): InterestResult {
  const basis = input.basis ?? 365;
  const den = BigInt(100 * 100 * basis);
  const items = [...input.items].sort((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") || (a.sourceId ?? "").localeCompare(b.sourceId ?? ""));

  const states: State[] = items.map((i) => {
    const delayFrom = i.dueDate ? addDays(i.dueDate, 1) : null;
    let rate: ItemInterest["rate"] = null;
    let missingRate: string | null = null;
    if (delayFrom && input.mode === "CONTRACTUAL" && input.contractual) {
      rate = { ratePct: input.contractual.ratePct, repoPct: null, validFrom: null, source: input.contractual.source };
    }
    if (delayFrom && input.mode === "STATUTORY") {
      const validFrom = halfYearStart(delayFrom);
      const row = input.rates.find((r) => r.validFrom === validFrom);
      if (row) rate = { ratePct: pct(hundredths(row.ratePct) + STATUTORY_MARGIN), repoPct: row.ratePct, validFrom, source: row.sourceUrl };
      else missingRate = validFrom;
    }
    return {
      itemId: i.id,
      sourceId: i.sourceId,
      principal: i.principal,
      dueDate: i.dueDate,
      delayFrom,
      rate,
      missingRate,
      days: 0,
      segments: [],
      interest: 0,
      costs: 0,
      rateH: rate ? hundredths(rate.ratePct) : 0,
      left: i.principal,
      accruedNum: BigInt(0),
      through: i.dueDate,
      paidInterest: 0,
      paidCosts: 0,
    };
  });

  // Days up to and including `date` accrue on the principal outstanding before a payment on that date.
  const accrueTo = (date: string) => {
    for (const s of states) {
      if (!s.through || !s.rate || date <= s.through) continue;
      const days = daysBetween(s.through, date);
      if (s.left > 0) {
        s.segments.push({ from: addDays(s.through, 1), to: date, principal: s.left, days });
        s.accruedNum += BigInt(s.left) * BigInt(s.rateH) * BigInt(days);
      }
      s.through = date;
    }
  };
  const owedInterest = (s: State) => halfUp(s.accruedNum, den) - s.paidInterest;
  const owedCosts = (s: State, date: string) =>
    (input.recoveryCosts && input.debtorKind === "BUSINESS" && s.dueDate && date > s.dueDate ? SECTION_3_MINIMUM : 0) - s.paidCosts;

  const missing = [...new Set(states.flatMap((s) => (s.missingRate ? [s.missingRate] : [])))].sort();
  // A payment is allocated over every item, so one missing rate leaves the whole balance without a number.
  const payments = missing.length > 0 ? [] : [...input.payments].sort((a, b) => a.paidOn.localeCompare(b.paidOn));

  let overpaid = 0;
  for (const p of payments) {
    accrueTo(p.paidOn);
    const step = allocate(
      {
        costs: states.reduce((n, s) => n + owedCosts(s, p.paidOn), 0),
        lateInterest: states.reduce((n, s) => n + owedInterest(s), 0),
        interest: 0,
        principal: states.reduce((n, s) => n + s.left, 0),
      },
      p.amount,
      input.order,
    );
    overpaid += step.unapplied;
    // Each bucket covers the oldest item first.
    let c = step.applied.costs, li = step.applied.lateInterest, pr = step.applied.principal;
    for (const s of states) {
      const tc = Math.min(c, owedCosts(s, p.paidOn));
      s.paidCosts += tc;
      c -= tc;
      const ti = Math.min(li, owedInterest(s));
      s.paidInterest += ti;
      li -= ti;
      const tp = Math.min(pr, s.left);
      s.left -= tp;
      pr -= tp;
    }
  }
  accrueTo(input.asOf);

  const out: ItemInterest[] = states.map((s) => ({
    itemId: s.itemId,
    sourceId: s.sourceId,
    principal: s.principal,
    dueDate: s.dueDate,
    delayFrom: s.delayFrom,
    rate: s.rate,
    missingRate: s.missingRate,
    days: s.delayFrom && input.asOf >= s.delayFrom ? daysBetween(s.dueDate!, input.asOf) : 0,
    segments: s.segments,
    interest: halfUp(s.accruedNum, den),
    costs: owedCosts(s, input.asOf) + s.paidCosts,
  }));
  if (missing.length > 0) {
    // Items that have a rate still show their own number when no payment couples them; the rest show none.
    const blocked = input.payments.length > 0;
    return {
      ok: false,
      code: "MISSING_REPO_RATE",
      dates: missing,
      basis,
      items: out.map((i) => (i.missingRate || blocked ? { ...i, segments: [], interest: 0, missingRate: i.missingRate ?? missing[0] } : i)),
    };
  }
  const left = {
    costs: states.reduce((n, s) => n + owedCosts(s, input.asOf), 0),
    lateInterest: states.reduce((n, s) => n + owedInterest(s), 0),
    interest: 0,
    principal: states.reduce((n, s) => n + s.left, 0),
  };
  return { ok: true, basis, items: out, balance: { ...left, total: left.costs + left.lateInterest + left.interest + left.principal, overpaid } };
}
