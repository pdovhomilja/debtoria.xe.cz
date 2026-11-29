import { db } from "@/lib/db";
import { guard, type GuardFailure } from "@/lib/services/guard";

export type CaseCardView = {
  id: string;
  reference: string;
  debtorName: string;
  amount: string;
  currency: string;
  status: string;
};

export type CaseMessageView = { id: string; channel: string; body: string; sentAt: Date };

// A refusal carries only its code, never case data.
export async function readCaseCard(
  userId: string | null,
  caseId: string,
): Promise<{ ok: true; value: CaseCardView } | GuardFailure> {
  const allowed = await guard(userId, "case.read", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const c = await db.case.findUniqueOrThrow({
    where: { id: caseId },
    select: { id: true, reference: true, amount: true, currency: true, status: true, debtor: { select: { name: true } } },
  });
  return {
    ok: true,
    value: {
      id: c.id,
      reference: c.reference,
      debtorName: c.debtor.name,
      amount: c.amount.toString(),
      currency: c.currency,
      status: c.status,
    },
  };
}

// The case's messages today are the communications sent to the debtor; channel messages come with A12.
export async function readCaseMessages(
  userId: string | null,
  caseId: string,
): Promise<{ ok: true; value: CaseMessageView[] } | GuardFailure> {
  const allowed = await guard(userId, "case.read", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const value = await db.debtorCommunication.findMany({
    where: { caseId },
    select: { id: true, channel: true, body: true, sentAt: true },
    orderBy: { sentAt: "asc" },
  });
  return { ok: true, value };
}
