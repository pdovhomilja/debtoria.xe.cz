import type { AppEnvironment } from "@prisma/client";
import { db } from "@/lib/db";
import { moduleEnabled, type PanelModule } from "@/lib/config";

export type PanelCase = {
  id: string;
  reference: string;
  debtorName: string;
  amount: string;
  currency: string;
  createdAt: Date;
};

// The owner's case list, the same in every panel section; a disabled section lists nothing.
export async function panelSection(
  orgId: string,
  module: PanelModule,
  environment: AppEnvironment,
): Promise<{ enabled: boolean; cases: PanelCase[] }> {
  if (!(await moduleEnabled(module, environment))) return { enabled: false, cases: [] };
  const cases = await db.case.findMany({
    where: { creditorOrgId: orgId, deletedAt: null },
    select: { id: true, reference: true, amount: true, currency: true, createdAt: true, debtor: { select: { name: true } } },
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
    })),
  };
}
