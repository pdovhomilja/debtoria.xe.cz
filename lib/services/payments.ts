import { db } from "@/lib/db";
import { audit } from "@/lib/audit";
import { assertTransition } from "@/lib/domain/case-machine";

// ---------- reconcilePayment ----------

export async function reconcilePayment(paymentId: string, adminId: string): Promise<void> {
  const payment = await db.payment.findUniqueOrThrow({ where: { id: paymentId } });
  if (payment.status !== "RECEIVED") {
    throw new Error(`Payment ${paymentId} is not RECEIVED (is ${payment.status})`);
  }

  await db.payment.update({ where: { id: paymentId }, data: { status: "RECONCILED" } });

  await db.caseEvent.create({
    data: {
      caseId: payment.caseId,
      type: "payment_reconciled",
      actorId: adminId,
      payload: { paymentId, amount: payment.amount.toString(), currency: payment.currency },
    },
  });

  await audit({
    actorId: adminId,
    actorRole: "ADMIN",
    action: "payments.reconciled",
    entityType: "Payment",
    entityId: paymentId,
    metadata: { caseId: payment.caseId },
  });
}

// ---------- closeCase ----------

export async function closeCase(caseId: string, adminId: string): Promise<void> {
  const kase = await db.case.findUniqueOrThrow({ where: { id: caseId } });

  // Brief: "SETTLED→CLOSED after rating or 30d". MVP decision: allow
  // immediately on admin judgment rather than gating on a rating/timer —
  // there's no rating flow yet (Task 12) and no scheduler for the 30d rule.
  assertTransition(kase.status, "CLOSED");

  await db.$transaction([
    db.case.update({ where: { id: caseId }, data: { status: "CLOSED" } }),
    db.caseEvent.create({
      data: {
        caseId,
        type: "state_change",
        fromState: kase.status,
        toState: "CLOSED",
        actorId: adminId,
      },
    }),
  ]);

  await audit({
    actorId: adminId,
    actorRole: "ADMIN",
    action: "payments.case_closed",
    entityType: "Case",
    entityId: caseId,
  });
}
