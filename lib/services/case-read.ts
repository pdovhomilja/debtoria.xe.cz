import { db } from "@/lib/db";
import { caseCard, type CaseCard } from "@/lib/domain/case-card";
import { buyerVisibleVersion, guard, purchaseHandoverAt, type GuardFailure } from "@/lib/services/guard";
import { caseHistory } from "@/lib/services/case-history";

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

// The full case card for /panel/pripady/[id]; the same guard as the card route.
export async function loadCaseCard(
  userId: string | null,
  caseId: string,
): Promise<{ ok: true; value: CaseCard } | GuardFailure> {
  const allowed = await guard(userId, "case.read", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const row = await db.case.findUniqueOrThrow({
    where: { id: caseId },
    select: {
      id: true,
      reference: true,
      origin: true,
      manageStage: true,
      status: true,
      collectionStatus: true,
      disputeState: true,
      debtorKind: true,
      amount: true,
      currency: true,
      dueDate: true,
      description: true,
      createdAt: true,
      debtor: { select: { name: true, type: true } },
      evidence: { select: { id: true, kind: true, fileName: true, objectKey: true, createdAt: true } },
      documents: { select: { id: true, type: true, objectKey: true, createdAt: true } },
      versions: { select: { id: true, docType: true, version: true, createdAt: true, visibility: true, origin: true, reviewedAt: true, supersededAt: true } },
      payments: {
        select: { id: true, amount: true, currency: true, method: true, status: true, receivedAt: true, externalRef: true },
        orderBy: { createdAt: "asc" },
      },
      claimItems: {
        select: { id: true, sourceId: true, principal: true, currency: true, issueDate: true, dueDate: true, description: true, confirmedAt: true },
        orderBy: [{ dueDate: "asc" }, { createdAt: "asc" }],
      },
    },
  });
  const [visible, boughtAt] = await Promise.all([buyerVisibleVersion(caseId), purchaseHandoverAt(caseId)]);
  const history = await caseHistory(caseId, { from: boughtAt ?? undefined });
  return { ok: true, value: caseCard({ ...row, history, versions: visible ? row.versions.filter(visible) : row.versions }) };
}
