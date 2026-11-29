import { db } from "@/lib/db";

// Read-only control overview of the four ledgers (A10, spec §5). Each ledger is its own query;
// nothing here adds rows of one ledger to another. Sums stay per currency and come back as text.
export type LedgerRow = { kind: string; currency: string; count: number; sum: string };

export async function ledgerOverview() {
  const [feeCharges, feeCorrections, feePayments, purchasePrices, debtorPayments] = await Promise.all([
    // Ledger 1: fee charges, and the corrections booked against them (by the charge's kind)
    db.$queryRaw<LedgerRow[]>`
      SELECT kind::text AS kind, currency, COUNT(*)::int AS count, SUM(amount)::text AS sum
      FROM "FeeCharge" GROUP BY 1, 2 ORDER BY 1, 2`,
    db.$queryRaw<LedgerRow[]>`
      SELECT c.kind::text AS kind, c.currency, COUNT(*)::int AS count, SUM(x.amount)::text AS sum
      FROM "FeeCorrection" x JOIN "FeeCharge" c ON c.id = x."feeChargeId" GROUP BY 1, 2 ORDER BY 1, 2`,
    // Ledger 2: fee payments
    db.$queryRaw<LedgerRow[]>`
      SELECT c.kind::text AS kind, c.currency, COUNT(*)::int AS count, SUM(p.amount)::text AS sum
      FROM "FeePayment" p JOIN "FeeCharge" c ON c.id = p."feeChargeId" GROUP BY 1, 2 ORDER BY 1, 2`,
    // Ledger 3: purchase prices (recorded only)
    db.$queryRaw<LedgerRow[]>`
      SELECT CASE WHEN "sellerConfirmedAt" IS NOT NULL AND "buyerConfirmedAt" IS NOT NULL
                  THEN 'CONFIRMED' ELSE 'UNCONFIRMED' END AS kind,
             currency, COUNT(*)::int AS count, SUM(amount)::text AS sum
      FROM "PurchasePriceRecord" GROUP BY 1, 2 ORDER BY 1, 2`,
    // Ledger 4: debtor payments (Payment)
    db.$queryRaw<LedgerRow[]>`
      SELECT status::text AS kind, currency, COUNT(*)::int AS count, SUM(amount)::text AS sum
      FROM "Payment" GROUP BY 1, 2 ORDER BY 1, 2`,
  ]);
  return { feeCharges, feeCorrections, feePayments, purchasePrices, debtorPayments };
}
