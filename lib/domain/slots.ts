// The calendar month a case slot belongs to: YYYY-MM in Europe/Prague, also for annual plans (O3).
const PRAGUE_MONTH = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague", year: "numeric", month: "2-digit" });

export function slotPeriod(at: Date): string {
  return PRAGUE_MONTH.format(at);
}

export type StoredStatus = "TRIALING" | "ACTIVE" | "PAST_DUE" | "READ_ONLY" | "CANCELED";
export type BillingStatus = "FREE" | "TRIALING" | "ACTIVE" | "PAST_DUE" | "READ_ONLY";

const DAY = 86_400_000;

// Spec §6: TRIALING → ACTIVE → PAST_DUE → (grace days, Config.d6) READ_ONLY. A firm is unpaid from the
// moment its paid (or trial) period ends; a payment moves currentPeriodEnd. Computed on every read,
// so no scheduler has to flip the status. No subscription, or a canceled one, = the FREE plan.
export function effectiveStatus(sub: { status: StoredStatus; currentPeriodEnd: Date } | null, graceDays: number, now: Date): BillingStatus {
  if (!sub || sub.status === "CANCELED") return "FREE";
  if (sub.status === "READ_ONLY") return "READ_ONLY";
  if (now < sub.currentPeriodEnd) return sub.status;
  return now.getTime() < sub.currentPeriodEnd.getTime() + graceDays * DAY ? "PAST_DUE" : "READ_ONLY";
}

// Activation uses one slot of the calendar month: refused at the plan's limit (null = no limit) and
// in READ_ONLY. Reading, messaging and notifications never go through this check.
export function activationVerdict(i: { status: BillingStatus; limit: number | null; used: number }): { ok: true } | { ok: false; code: "READ_ONLY" | "CASE_LIMIT_REACHED" } {
  if (i.status === "READ_ONLY") return { ok: false, code: "READ_ONLY" };
  if (i.limit !== null && i.used >= i.limit) return { ok: false, code: "CASE_LIMIT_REACHED" };
  return { ok: true };
}
