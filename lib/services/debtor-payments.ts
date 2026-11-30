import { z } from "zod";
import { Prisma, type AppEnvironment, type ManageStage } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx, withAudit } from "@/lib/audit";
import { manageTransitions } from "@/lib/domain/manage-stage";
import type { AllocationOrder } from "@/lib/domain/allocation";
import { toHalere, type Balance } from "@/lib/domain/balance";
import { guard, type GuardFailure } from "@/lib/services/guard";
import { caseInterest, pragueToday } from "@/lib/services/interest";

// Ledger 4, debtor payments (B04): the owner, or an agency with a mandate, records a payment the
// debtor made (date, amount, bank reference). One payment per bank reference per case. The balance is
// derived from the claim items, late interest and § 3 costs (B05) and every received payment, allocated per § 1932.

const CLOSED: ManageStage[] = ["PAID", "WRITTEN_OFF", "SOLD", "LEGACY"];

export const paymentInputSchema = z.object({
  paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/).refine((v) => toHalere(v) > 0),
  externalRef: z.string().trim().min(1).max(140),
});

export const allocationInputSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("STATUTORY") }),
  z.object({ mode: z.literal("PRINCIPAL_ONLY"), reason: z.string().trim().min(1).max(500) }),
]);

export type PaymentInput = z.infer<typeof paymentInputSchema>;
type Invalid = { ok: false; code: "INVALID" };

// Amounts as Decimal strings ("350000.00") for the card; order = the § 1932 order applied.
// canRecord: the reader may record payments and change the order (owner or mandated agency).
export type BalanceView = { [K in keyof Balance]: string } & { order: AllocationOrder; reason: string | null; canRecord: boolean };

const kc = (h: number) => `${Math.trunc(h / 100)}.${String(h % 100).padStart(2, "0")}`;

type CaseRow = { amount: Prisma.Decimal; debtorKind: "BUSINESS" | "CONSUMER"; allocationMode: "STATUTORY" | "PRINCIPAL_ONLY" };

function orderOf(c: CaseRow): AllocationOrder {
  return c.allocationMode === "PRINCIPAL_ONLY" ? "PRINCIPAL_ONLY" : c.debtorKind;
}

// Interest, § 3 costs and every received payment, as of today (Europe/Prague). null = a repo rate is
// missing, so there is no number (spec §10 rule 1).
async function caseBalance(client: Prisma.TransactionClient, caseId: string): Promise<{ ok: true; balance: Balance } | { ok: false; dates: string[] }> {
  const r = await caseInterest(client, caseId, pragueToday());
  return r.ok ? { ok: true, balance: r.balance } : { ok: false, dates: r.dates };
}

const CASE_SELECT = { amount: true, debtorKind: true, allocationMode: true, allocationReason: true, manageStage: true, ownerOrgId: true, currency: true } as const;

export async function recordPayment(
  userId: string | null,
  caseId: string,
  input: PaymentInput,
  environment: AppEnvironment,
): Promise<{ ok: true; paymentId: string } | GuardFailure | Invalid | { ok: false; code: "CASE_CLOSED" } | { ok: false; code: "DUPLICATE"; paymentId: string }> {
  const allowed = await guard(userId, "payment.record", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const parsed = paymentInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "INVALID" };
  const p = parsed.data;

  try {
    return await db.$transaction(async (tx) => {
      // The Case lock orders concurrent recordings: the second one sees the first payment.
      await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${caseId} FOR UPDATE`;
      const kase = await tx.case.findUniqueOrThrow({ where: { id: caseId }, select: CASE_SELECT });
      const existing = await tx.payment.findUnique({ where: { caseId_externalRef: { caseId, externalRef: p.externalRef } }, select: { id: true } });
      if (existing) return { ok: false as const, code: "DUPLICATE" as const, paymentId: existing.id };
      if (CLOSED.includes(kase.manageStage)) return { ok: false as const, code: "CASE_CLOSED" as const };

      const byAgency = allowed.acting.actingForOrgId !== kase.ownerOrgId;
      const row = await tx.payment.create({
        data: {
          caseId,
          amount: p.amount,
          currency: kase.currency,
          method: "BANK_TRANSFER",
          status: "RECEIVED",
          receivedAt: new Date(p.paidOn),
          externalRef: p.externalRef,
          recordedById: allowed.actor.userId,
          source: byAgency ? "AGENCY_RECORDED" : "CREDITOR_RECORDED",
        },
        select: { id: true },
      });
      // Balance 0 → PAID (spec §6), from any stage that may end there (not DRAFT).
      const after = await caseBalance(tx, caseId);
      const paid = after.ok && after.balance.total === 0 && manageTransitions[kase.manageStage].includes("PAID");
      if (paid) await tx.case.update({ where: { id: caseId }, data: { manageStage: "PAID" } });
      await auditTx(tx, {
        actorId: allowed.actor.userId,
        action: "payment.record",
        entityType: "Payment",
        entityId: row.id,
        environment,
        ...allowed.acting,
        metadata: { caseId, amount: p.amount, ...(paid && { manageStage: "PAID" }) },
      });
      return { ok: true as const, paymentId: row.id };
    });
  } catch (e) {
    // Backstop: the unique (caseId, externalRef) index refused a second insert.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const hit = await db.payment.findUnique({ where: { caseId_externalRef: { caseId, externalRef: p.externalRef } }, select: { id: true } });
      if (hit) return { ok: false, code: "DUPLICATE", paymentId: hit.id };
    }
    throw e;
  }
}

// STATUTORY (§ 1932 by debtorKind) or PRINCIPAL_ONLY with the reason the user records: the debtor
// designated principal and the creditor agreed. The whole balance is recomputed in the new order.
export async function setAllocationMode(
  userId: string | null,
  caseId: string,
  input: z.input<typeof allocationInputSchema>,
  environment: AppEnvironment,
): Promise<{ ok: true } | GuardFailure | Invalid> {
  const allowed = await guard(userId, "payment.record", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const parsed = allocationInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "INVALID" };
  const v = parsed.data;
  const reason = v.mode === "PRINCIPAL_ONLY" ? v.reason : null;

  return withAudit(async (tx) => {
    await tx.case.update({ where: { id: caseId }, data: { allocationMode: v.mode, allocationReason: reason } });
    return {
      result: { ok: true as const },
      audit: { actorId: allowed.actor.userId, action: "payment.allocationMode", entityType: "Case", entityId: caseId, environment, ...allowed.acting, reason: reason ?? undefined, metadata: { mode: v.mode } },
    };
  });
}

// The card's balance: principal, interest and costs outstanding, and the order used.
export async function readBalance(
  userId: string | null,
  caseId: string,
): Promise<{ ok: true; value: BalanceView } | GuardFailure | { ok: false; code: "MISSING_REPO_RATE"; dates: string[] }> {
  const allowed = await guard(userId, "case.read", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const kase = await db.case.findUniqueOrThrow({ where: { id: caseId }, select: CASE_SELECT });
  const computed = await caseBalance(db, caseId);
  if (!computed.ok) return { ok: false, code: "MISSING_REPO_RATE", dates: computed.dates };
  const b = computed.balance;
  return {
    ok: true,
    value: {
      costs: kc(b.costs),
      lateInterest: kc(b.lateInterest),
      interest: kc(b.interest),
      principal: kc(b.principal),
      total: kc(b.total),
      overpaid: kc(b.overpaid),
      order: orderOf(kase),
      reason: kase.allocationReason,
      canRecord: (await guard(userId, "payment.record", { kind: "case", caseId })).ok,
    },
  };
}
