import type { AppEnvironment } from "@prisma/client";
import { db } from "@/lib/db";
import { moduleEnabled, type PanelModule } from "@/lib/config";
import { sectionWork } from "@/lib/domain/section-work";

export type PanelCase = {
  id: string;
  reference: string;
  debtorName: string;
  amount: string;
  currency: string;
  createdAt: Date;
  stage: string; // dictionary key of the case's stage in this section (U04)
  next: string | null; // dictionary key of the next step, null when there is none
};

// The owner's case list, the same cases in every panel section (T01), each with its stage and next step in
// that section (U04); a disabled section lists nothing.
export async function panelSection(
  orgId: string,
  module: PanelModule,
  environment: AppEnvironment,
): Promise<{ enabled: boolean; cases: PanelCase[] }> {
  if (!(await moduleEnabled(module, environment))) return { enabled: false, cases: [] };
  const cases = await db.case.findMany({
    where: { ownerOrgId: orgId, deletedAt: null },
    select: {
      id: true,
      reference: true,
      amount: true,
      currency: true,
      createdAt: true,
      origin: true,
      manageStage: true,
      disputeState: true,
      collectionStatus: true,
      debtor: { select: { name: true } },
      offers: { select: { type: true, status: true, deals: { select: { status: true } } } },
    },
    orderBy: { createdAt: "desc" },
  });
  return {
    enabled: true,
    cases: cases.map((c) => ({
      id: c.id,
      reference: c.reference,
      debtorName: c.debtor.name,
      amount: c.amount.toString(),
      currency: c.currency,
      createdAt: c.createdAt,
      ...sectionWork(module, c),
    })),
  };
}
