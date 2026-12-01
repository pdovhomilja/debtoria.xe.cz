import { db } from "@/lib/db";

// Invoice numbers of uploaded invoice versions (U02): the claim item that holds each one. Callers pass
// only version IDs their own guarded read returned. A redacted copy has no claim item, so it stays
// unnumbered for the counterparties who see only copies.
export async function invoiceNumbers(versionIds: string[]): Promise<Map<string, string>> {
  const items = await db.claimItem.findMany({ where: { evidenceId: { in: versionIds } }, select: { evidenceId: true, sourceId: true } });
  return new Map(items.map((i) => [i.evidenceId!, i.sourceId]));
}
