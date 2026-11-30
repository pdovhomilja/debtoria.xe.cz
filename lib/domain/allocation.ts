// How one debtor payment covers what is owed (OZ § 1932, spec §10 rule 5). Pure, haléře integers.

export type Buckets = { costs: number; lateInterest: number; interest: number; principal: number };

// BUSINESS = § 1932(1); CONSUMER = § 1932(2) (consumer debtor in delay); PRINCIPAL_ONLY = the debtor
// designated the payment for principal and the creditor agreed (recorded with a reason on the case).
export type AllocationOrder = "BUSINESS" | "CONSUMER" | "PRINCIPAL_ONLY";

const ORDERS: Record<AllocationOrder, (keyof Buckets)[]> = {
  BUSINESS: ["costs", "lateInterest", "interest", "principal"],
  CONSUMER: ["costs", "principal", "interest", "lateInterest"],
  PRINCIPAL_ONLY: ["principal"],
};

export const ZERO: Buckets = { costs: 0, lateInterest: 0, interest: 0, principal: 0 };

// unapplied: what is left after every bucket in the order is covered (an overpayment).
export function allocate(
  outstanding: Buckets,
  amount: number,
  order: AllocationOrder,
): { applied: Buckets; outstanding: Buckets; unapplied: number } {
  const applied = { ...ZERO };
  const left = { ...outstanding };
  let rest = amount;
  for (const bucket of ORDERS[order]) {
    const take = Math.min(rest, left[bucket]);
    applied[bucket] = take;
    left[bucket] -= take;
    rest -= take;
  }
  return { applied, outstanding: left, unapplied: rest };
}
