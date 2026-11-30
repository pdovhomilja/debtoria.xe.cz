import { z } from "zod";
import type { AppEnvironment, JobStatus, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx } from "@/lib/audit";
import { fakeSmsProvider } from "@/lib/providers/fakes/sms";
import type { SmsProvider } from "@/lib/providers/types";
import { guard, type GuardFailure } from "@/lib/services/guard";
import { balancesOf, sendAutomaticSms } from "@/lib/services/packages";

// Reminder automation (B11, spec §6): the owner activates a sequence of automatic SMS reminders, paid
// from the firm's package. Each step is a Job the cron tick runs; right before sending it re-checks the
// balance, the dispute state and the package (sendAutomaticSms does that under the Case lock). A full
// payment cancels the step, a dispute pauses it until the owner resumes with a reason.

const DAY = 86_400_000;
// Days after activation of each step: the first SMS goes out on the next tick.
export const REMINDER_STEP_DAYS = [0, 7, 14];

const stepKey = (caseId: string, step: number) => `reminders:${caseId}:${step}`;
const stepOf = (key: string) => Number(key.slice(key.lastIndexOf(":") + 1));

// Keeps the sequence's spacing for the case's PENDING steps: after a sent step (`sent`), the next one
// goes no earlier than its gap from `now`; on a resume (no `sent`) the first remaining step is due now.
// So a long dispute or a cron outage never sends several steps at once.
async function respace(client: Prisma.TransactionClient, caseId: string, now: Date, sent?: number) {
  const jobs = await client.job.findMany({ where: { caseId, kind: "REMINDER_SMS", status: "PENDING" }, select: { id: true, runAt: true, idempotencyKey: true } });
  let prev = sent === undefined ? null : { step: sent, at: now };
  for (const j of jobs.sort((a, b) => stepOf(a.idempotencyKey) - stepOf(b.idempotencyKey))) {
    const step = stepOf(j.idempotencyKey);
    const earliest = prev ? prev.at.getTime() + (REMINDER_STEP_DAYS[step] - REMINDER_STEP_DAYS[prev.step]) * DAY : now.getTime();
    const runAt = new Date(Math.max(j.runAt.getTime(), earliest));
    if (runAt.getTime() !== j.runAt.getTime()) await client.job.update({ where: { id: j.id }, data: { runAt } });
    prev = { step, at: runAt };
  }
}

const CURRENT_REMINDER = { docType: "reminder", supersededAt: null } as const;

type ActivateResult =
  | { ok: true; replay?: true }
  | GuardFailure
  | { ok: false; code: "NOT_SENDABLE" } // no current reminder document to point the SMS at
  | { ok: false; code: "NO_RECIPIENT" } // the debtor has no phone number on record
  | { ok: false; code: "DISPUTED" }
  | { ok: false; code: "PACKAGE_REQUIRED" }; // no valid package with a unit left

// "Zapnout automatické upomínky": the owner's explicit instruction for the paid automation. One
// sequence per case: a repeat (double click, or a second activation) changes nothing.
export async function activateReminders(userId: string | null, caseId: string, environment: AppEnvironment, now = new Date()): Promise<ActivateResult> {
  const allowed = await guard(userId, "dispatch.send", { kind: "case", caseId });
  if (!allowed.ok) return allowed;

  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "Case" WHERE id = ${caseId} FOR UPDATE`;
    if (await tx.job.findUnique({ where: { idempotencyKey: stepKey(caseId, 0) }, select: { id: true } })) return { ok: true as const, replay: true as const };
    const c = await tx.case.findUniqueOrThrow({
      where: { id: caseId },
      select: { ownerOrgId: true, disputeState: true, debtor: { select: { phone: true } }, versions: { where: CURRENT_REMINDER, select: { id: true }, take: 1 } },
    });
    if (c.versions.length === 0) return { ok: false as const, code: "NOT_SENDABLE" as const };
    if (!c.debtor.phone) return { ok: false as const, code: "NO_RECIPIENT" as const };
    if (c.disputeState === "DISPUTED") return { ok: false as const, code: "DISPUTED" as const };
    if (!(await balancesOf(tx, c.ownerOrgId)).some((b) => b.left > 0 && b.validUntil > now)) return { ok: false as const, code: "PACKAGE_REQUIRED" as const };

    await tx.job.createMany({
      data: REMINDER_STEP_DAYS.map((d, step) => ({ kind: "REMINDER_SMS" as const, caseId, runAt: new Date(now.getTime() + d * DAY), idempotencyKey: stepKey(caseId, step) })),
    });
    await auditTx(tx, {
      actorId: allowed.actor.userId,
      action: "reminders.activated",
      entityType: "Case",
      entityId: caseId,
      environment,
      ...allowed.acting,
      metadata: { steps: REMINDER_STEP_DAYS.length },
    });
    return { ok: true as const };
  });
}

// One step of the sequence, run by the tick. The job's key is the Dispatch key, so the step sends at
// most once. Returns the job's final status.
export async function runReminderJob(
  job: { caseId: string | null; idempotencyKey: string },
  environment: AppEnvironment,
  sms: SmsProvider = fakeSmsProvider,
  now = new Date(),
): Promise<{ status: Exclude<JobStatus, "PENDING" | "RUNNING">; lastError?: string }> {
  const v = job.caseId ? await db.documentVersion.findFirst({ where: { caseId: job.caseId, ...CURRENT_REMINDER }, select: { id: true } }) : null;
  if (!v) return { status: "FAILED", lastError: "NOT_SENDABLE" };
  const r = await sendAutomaticSms(v.id, job.idempotencyKey, environment, sms);
  if (r.ok) {
    await respace(db, job.caseId!, now, stepOf(job.idempotencyKey));
    return { status: "DONE" };
  }
  if (r.code === "PAID" || r.code === "CASE_CLOSED") return { status: "CANCELLED", lastError: r.code };
  if (r.code === "DISPUTED") return { status: "PAUSED", lastError: r.code };
  return { status: "FAILED", lastError: r.code };
}

const reasonSchema = z.string().trim().min(1).max(500);

// "Obnovit": the owner ends the dispute stop with a reason (spec §6). disputeState DISPUTED → RESUMED,
// and the case's PAUSED steps become PENDING again: the first due now, the rest at their usual spacing.
export async function resumeAfterDispute(
  userId: string | null,
  caseId: string,
  reason: string,
  environment: AppEnvironment,
  now = new Date(),
): Promise<{ ok: true } | GuardFailure | { ok: false; code: "INVALID" | "NOT_DISPUTED" }> {
  const allowed = await guard(userId, "dispute.resume", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const parsed = reasonSchema.safeParse(reason);
  if (!parsed.success) return { ok: false, code: "INVALID" };

  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "Case" WHERE id = ${caseId} FOR UPDATE`;
    const c = await tx.case.findUniqueOrThrow({ where: { id: caseId }, select: { disputeState: true } });
    if (c.disputeState !== "DISPUTED") return { ok: false as const, code: "NOT_DISPUTED" as const };
    await tx.case.update({ where: { id: caseId }, data: { disputeState: "RESUMED" } });
    const resumed = await tx.job.updateMany({ where: { caseId, status: "PAUSED" }, data: { status: "PENDING", lastError: null } });
    await respace(tx, caseId, now);
    await auditTx(tx, {
      actorId: allowed.actor.userId,
      action: "dispute.resumed",
      entityType: "Case",
      entityId: caseId,
      environment,
      ...allowed.acting,
      reason: parsed.data,
      metadata: { disputeState: "RESUMED", jobsResumed: resumed.count },
    });
    return { ok: true as const };
  });
}

// The case's reminder steps for the Dokumenty tab, in order; anyone who may read the case.
export async function caseReminderJobs(userId: string | null, caseId: string) {
  const allowed = await guard(userId, "case.read", { kind: "case", caseId });
  if (!allowed.ok) return [];
  return db.job.findMany({ where: { caseId, kind: "REMINDER_SMS" }, orderBy: { runAt: "asc" }, select: { id: true, runAt: true, status: true, lastError: true } });
}
