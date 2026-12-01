import { db } from "@/lib/db";

export type CaseHistoryEntry = { id: string; action: string; createdAt: Date; step?: string };

// U09: the case's journey = its audit rows, oldest first. A row belongs to the case when it is about the
// case itself, names the case in its metadata, or is about one of the case's offers, their channels, its
// deals, their handovers and purchase price records, or its document versions (rows that carry no
// caseId). Channel messages and assessment grants stay in their channels. Only the action and the time
// leave this function, never the metadata (it can hold debtor data); U12: plus the step key of a handover step.
export async function caseHistory(caseId: string, window: { from?: Date; until?: Date } = {}): Promise<CaseHistoryEntry[]> {
  const [offers, channels, deals, versions] = await Promise.all([
    db.offer.findMany({ where: { caseId }, select: { id: true } }),
    db.channel.findMany({ where: { offer: { caseId } }, select: { id: true } }),
    db.deal.findMany({ where: { offer: { caseId } }, select: { id: true } }),
    db.documentVersion.findMany({ where: { caseId }, select: { id: true } }),
  ]);
  const dealIds = deals.map((d) => d.id);
  const [handovers, prices] = await Promise.all([
    db.handover.findMany({ where: { dealId: { in: dealIds } }, select: { id: true } }),
    db.purchasePriceRecord.findMany({ where: { dealId: { in: dealIds } }, select: { id: true } }),
  ]);
  const ids = (entityType: string, rows: { id: string }[]) => ({ entityType, entityId: { in: rows.map((x) => x.id) } });
  const rows = await db.auditLog.findMany({
    where: {
      OR: [
        { entityType: "Case", entityId: caseId },
        { metadata: { path: ["caseId"], equals: caseId } },
        ids("Offer", offers),
        ids("Channel", channels),
        ids("Deal", deals),
        ids("Handover", handovers),
        ids("PurchasePriceRecord", prices),
        ids("DocumentVersion", versions),
      ],
      NOT: { action: { startsWith: "channel." } },
      createdAt: { gte: window.from, lte: window.until },
    },
    select: { id: true, action: true, createdAt: true, metadata: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return rows.map(({ metadata, ...row }) => {
    const step = row.action === "handover.step" ? (metadata as { step?: unknown } | null)?.step : undefined;
    return typeof step === "string" ? { ...row, step } : row;
  });
}
