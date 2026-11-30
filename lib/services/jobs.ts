import type { AppEnvironment, JobStatus } from "@prisma/client";
import { db } from "@/lib/db";
import type { SmsProvider } from "@/lib/providers/types";
import { runReminderJob } from "@/lib/services/reminders";

// The scheduler (B11): POST /api/cron/tick (a Coolify scheduled task every 5 minutes) runs every
// PENDING job whose runAt has come. A job is claimed by moving it PENDING → RUNNING in one UPDATE, so
// two ticks running at once never run the same job; it then ends DONE, CANCELLED, PAUSED or FAILED.

const BATCH = 100;

export type TickResult = Record<Exclude<JobStatus, "PENDING" | "RUNNING">, number>;

export async function runDueJobs(environment: AppEnvironment, deps: { now?: Date; sms?: SmsProvider } = {}): Promise<TickResult> {
  const now = deps.now ?? new Date();
  const due = await db.job.findMany({ where: { status: "PENDING", runAt: { lte: now } }, orderBy: { runAt: "asc" }, take: BATCH, select: { id: true, kind: true, caseId: true, idempotencyKey: true } });
  const result: TickResult = { DONE: 0, CANCELLED: 0, PAUSED: 0, FAILED: 0 };
  for (const job of due) {
    const claimed = await db.job.updateMany({ where: { id: job.id, status: "PENDING" }, data: { status: "RUNNING" } });
    if (claimed.count === 0) continue;
    let outcome: { status: keyof TickResult; lastError?: string };
    try {
      outcome = await runReminderJob(job, environment, deps.sms);
    } catch (e) {
      // The error name only: messages may quote debtor data (logs stay PII-free, docs/11).
      console.error(`[jobs] ${job.kind} ${job.id} failed: ${(e as Error).name}`);
      outcome = { status: "FAILED", lastError: (e as Error).name };
    }
    await db.job.update({ where: { id: job.id }, data: { status: outcome.status, lastError: outcome.lastError ?? null } });
    result[outcome.status]++;
  }
  return result;
}
