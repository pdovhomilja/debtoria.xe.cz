import { z } from "zod";
import type { AppEnvironment, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { withAudit } from "@/lib/audit";
import { calculateInterest, type InterestMode, type InterestResult } from "@/lib/domain/interest";
import { toHalere } from "@/lib/domain/balance";
import { guard, type GuardFailure } from "@/lib/services/guard";
import { isSupport } from "@/lib/services/support";

// Late interest on a case (B05, spec §10): the repo-rate table support maintains, the case's interest
// settings (the user's choice) and the calculation the card and the balance read.

const COUNTED = ["RECEIVED", "RECONCILED"] as const;
const RATE = /^\d{1,2}(\.\d{1,2})?$/;

export const repoRateSchema = z.object({
  validFrom: z.string().regex(/^\d{4}-(01|07)-01$/),
  ratePct: z.string().regex(RATE),
  sourceUrl: z.url({ protocol: /^https?$/ }),
});

export const interestSettingsSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("NONE"), recoveryCosts: z.boolean() }),
  z.object({ mode: z.literal("STATUTORY"), recoveryCosts: z.boolean() }),
  z.object({ mode: z.literal("CONTRACTUAL"), ratePct: z.string().regex(RATE), source: z.string().trim().min(1).max(200), recoveryCosts: z.boolean() }),
]);

type Invalid = { ok: false; code: "INVALID" };
const day = (d: Date) => d.toISOString().slice(0, 10);
const PRAGUE_DAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Prague" });
export const pragueToday = () => PRAGUE_DAY.format(new Date());

export async function listRepoRates() {
  const rows = await db.repoRate.findMany({ orderBy: { validFrom: "desc" } });
  return rows.map((r) => ({ validFrom: day(r.validFrom), ratePct: r.ratePct.toFixed(2), sourceUrl: r.sourceUrl, enteredAt: r.enteredAt }));
}

// Support enters (or corrects) the rate valid on 1 January or 1 July, with the ČNB source URL.
export async function saveRepoRate(
  userId: string,
  input: z.input<typeof repoRateSchema>,
  environment: AppEnvironment,
): Promise<{ ok: true } | { ok: false; code: "FORBIDDEN" } | Invalid> {
  if (!(await isSupport(userId))) return { ok: false, code: "FORBIDDEN" };
  const parsed = repoRateSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "INVALID" };
  const v = parsed.data;
  const validFrom = new Date(`${v.validFrom}T00:00:00Z`);
  return withAudit(async (tx) => {
    const before = await tx.repoRate.findUnique({ where: { validFrom } });
    const row = await tx.repoRate.upsert({
      where: { validFrom },
      create: { validFrom, ratePct: v.ratePct, sourceUrl: v.sourceUrl, enteredById: userId },
      update: { ratePct: v.ratePct, sourceUrl: v.sourceUrl, enteredById: userId, enteredAt: new Date() },
    });
    return {
      result: { ok: true as const },
      audit: {
        actorId: userId,
        action: "repoRate.save",
        entityType: "RepoRate",
        entityId: row.id,
        environment,
        metadata: { validFrom: v.validFrom, ratePct: v.ratePct, sourceUrl: v.sourceUrl, ...(before && { previous: before.ratePct.toFixed(2) }) },
      },
    };
  });
}

// The user's choice (spec §10 rule 7): the mode, a contractual rate with its source, and § 3.
export async function setInterestSettings(
  userId: string | null,
  caseId: string,
  input: z.input<typeof interestSettingsSchema>,
  environment: AppEnvironment,
): Promise<{ ok: true } | GuardFailure | Invalid> {
  const allowed = await guard(userId, "payment.record", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const parsed = interestSettingsSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "INVALID" };
  const v = parsed.data;
  const contractual = v.mode === "CONTRACTUAL" ? { interestRatePct: v.ratePct, interestSource: v.source } : { interestRatePct: null, interestSource: null };
  return withAudit(async (tx) => {
    await tx.case.update({ where: { id: caseId }, data: { interestMode: v.mode, recoveryCosts: v.recoveryCosts, ...contractual } });
    return {
      result: { ok: true as const },
      audit: { actorId: allowed.actor.userId, action: "interest.settings", entityType: "Case", entityId: caseId, environment, ...allowed.acting, metadata: { ...v } },
    };
  });
}

// Everything the calculation needs, read with the caller's client (inside a transaction when locked).
export async function caseInterest(client: Prisma.TransactionClient, caseId: string, asOf: string): Promise<InterestResult> {
  const c = await client.case.findUniqueOrThrow({
    where: { id: caseId },
    select: {
      amount: true,
      dueDate: true,
      debtorKind: true,
      allocationMode: true,
      interestMode: true,
      interestRatePct: true,
      interestSource: true,
      recoveryCosts: true,
      claimItems: { select: { id: true, sourceId: true, principal: true, dueDate: true } },
      payments: { where: { status: { in: [...COUNTED] } }, select: { amount: true, receivedAt: true, createdAt: true }, orderBy: [{ receivedAt: "asc" }, { createdAt: "asc" }] },
    },
  });
  // A legacy case has no claim items: its cached total and due date stand in as one item.
  const items =
    c.claimItems.length > 0
      ? c.claimItems.map((i) => ({ id: i.id, sourceId: i.sourceId, principal: toHalere(i.principal.toString()), dueDate: day(i.dueDate) }))
      : [{ id: caseId, sourceId: null, principal: toHalere(c.amount.toString()), dueDate: c.dueDate ? day(c.dueDate) : null }];
  const rates = c.interestMode === "STATUTORY" ? await client.repoRate.findMany() : [];
  return calculateInterest({
    mode: c.interestMode as InterestMode,
    contractual: c.interestRatePct && c.interestSource ? { ratePct: c.interestRatePct.toFixed(2), source: c.interestSource } : null,
    items,
    payments: c.payments.map((p) => ({ paidOn: day(p.receivedAt ?? p.createdAt), amount: toHalere(p.amount.toString()) })),
    order: c.allocationMode === "PRINCIPAL_ONLY" ? "PRINCIPAL_ONLY" : c.debtorKind,
    debtorKind: c.debtorKind,
    recoveryCosts: c.recoveryCosts,
    rates: rates.map((r) => ({ validFrom: day(r.validFrom), ratePct: r.ratePct.toFixed(2), sourceUrl: r.sourceUrl })),
    asOf,
  });
}

export type InterestView = {
  mode: InterestMode;
  recoveryCosts: boolean;
  contractual: { ratePct: string; source: string } | null;
  asOf: string;
  result: InterestResult;
};

// The card's interest section: per item the rate, its source, the days and the segments.
export async function readInterest(userId: string | null, caseId: string, asOf = pragueToday()): Promise<{ ok: true; value: InterestView } | GuardFailure> {
  const allowed = await guard(userId, "case.read", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const c = await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { interestMode: true, recoveryCosts: true, interestRatePct: true, interestSource: true } });
  return {
    ok: true,
    value: {
      mode: c.interestMode,
      recoveryCosts: c.recoveryCosts,
      contractual: c.interestRatePct && c.interestSource ? { ratePct: c.interestRatePct.toFixed(2), source: c.interestSource } : null,
      asOf,
      result: await caseInterest(db, caseId, asOf),
    },
  };
}
