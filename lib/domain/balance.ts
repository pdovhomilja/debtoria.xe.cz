import { allocate, type AllocationOrder, type Buckets } from "@/lib/domain/allocation";

// What the debtor still owes: the amounts owed, less every payment allocated in the order it was
// received (spec §10). Pure, haléře integers; interest comes in as an amount (B05 computes it).
export type Balance = Buckets & { total: number; overpaid: number };

export function balance(input: { owed: Buckets; payments: number[]; order: AllocationOrder }): Balance {
  let left = input.owed;
  let overpaid = 0;
  for (const amount of input.payments) {
    const step = allocate(left, amount, input.order);
    left = step.outstanding;
    overpaid += step.unapplied;
  }
  return { ...left, total: left.costs + left.lateInterest + left.interest + left.principal, overpaid };
}

// A Decimal(14,2) as a string ("100000", "1095.89") → haléře, read digit by digit (no float maths).
export function toHalere(value: string): number {
  const [whole, frac = ""] = value.split(".");
  return Number(whole) * 100 + Number(frac.padEnd(2, "0").slice(0, 2));
}
