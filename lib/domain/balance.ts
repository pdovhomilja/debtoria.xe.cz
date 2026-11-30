import type { Buckets } from "@/lib/domain/allocation";

// What the debtor still owes, per bucket, after every payment is allocated (spec §10). Computed by
// calculateInterest() in lib/domain/interest.ts; haléře integers.
export type Balance = Buckets & { total: number; overpaid: number };

// A Decimal(14,2) as a string ("100000", "1095.89") → haléře, read digit by digit (no float maths).
export function toHalere(value: string): number {
  const [whole, frac = ""] = value.split(".");
  return Number(whole) * 100 + Number(frac.padEnd(2, "0").slice(0, 2));
}
