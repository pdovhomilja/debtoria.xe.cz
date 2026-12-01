import { randomUUID } from "node:crypto";
import { Prisma, type AppEnvironment, type DealSide, type DealStatus, type DealType } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx } from "@/lib/audit";
import { ConfigMissing, ConfigNotApproved, getConfig } from "@/lib/config";
import { OPEN_DEAL, approvalStep, assertDealTransition } from "@/lib/domain/deal-machine";
import { computeCaseProgress } from "@/lib/domain/payments-progress";
import { CONDITIONS, negotiable, orgPseudonym, proposalSchema, termsHash, type DealTerms } from "@/lib/domain/deal-terms";
import { guard, guardAudited, type Acting, type GuardFailure } from "@/lib/services/guard";
import { productionGate, type NotReady } from "@/lib/services/readiness";
import { ACTIVE_COMMITMENT, mandateHeld } from "@/lib/services/commitments";
import { caseInterest, pragueToday } from "@/lib/services/interest";

// Deals (spec §5–§6, A15). A deal belongs to one channel (offer + counterparty firm). Its terms live in
// immutable DealVersions; whatever changes (price, balance, parties, fee schedule, payers, package,
// documents) makes version n+1, sends the deal back to NEGOTIATING, and earlier approvals stop
// counting: an Approval counts only on the deal's current version. The terms are rebuilt from the
// live case and config on every read and approval, so a change made anywhere is caught before a
// side confirms stale terms. A read only reports the change (`stale`); the new version is written by
// a guarded write: an owner's proposal or approval. The first approval → AWAITING_COUNTERPARTY; the final one is A16.

const NOT_FOUND = { ok: false, code: "NOT_FOUND" } as const;
const STALE_VERSION = { ok: false, code: "STALE_VERSION" } as const;
const DEAL_CLOSED = { ok: false, code: "DEAL_CLOSED" } as const;
const INVALID_TERMS = { ok: false, code: "INVALID_TERMS" } as const;
const CASE_COMMITTED = { ok: false, code: "CASE_COMMITTED" } as const;
const FEE_SCHEDULE_CHANGED = { ok: false, code: "FEE_SCHEDULE_CHANGED" } as const;
const OFFER_CLOSED = { ok: false, code: "OFFER_CLOSED" } as const;

type TermsRefusal = { ok: false; code: "CONFIG_NOT_APPROVED" | "FEE_SCHEDULE_MISSING" };
type Tx = Prisma.TransactionClient;
type Negotiable = Pick<DealTerms, "price" | "collection" | "packageDocVersionIds" | "documentVersionIds">;
type DealRow = { id: string; offerId: string; status: DealStatus; currentVersionId: string | null; counterpartyOrgId: string; offer: { type: DealType; caseId: string } };

const DEAL_SELECT = { id: true, offerId: true, status: true, currentVersionId: true, counterpartyOrgId: true, offer: { select: { type: true, caseId: true } } } as const;
const CLOSED_DEAL: DealStatus[] = ["REJECTED", "WITHDRAWN", "EXPIRED", "CANCELLED"];

// The full terms from what was negotiated plus the live case, parties and D1 fee schedule.
async function buildTerms(tx: Tx, deal: DealRow, neg: Negotiable, environment: AppEnvironment): Promise<{ ok: true; terms: DealTerms } | TermsRefusal> {
  let feeVersion: number;
  try {
    feeVersion = (await getConfig("d1", environment)).feeScheduleVersion[deal.offer.type];
  } catch (e) {
    if (e instanceof ConfigMissing || e instanceof ConfigNotApproved) return { ok: false, code: "CONFIG_NOT_APPROVED" };
    throw e;
  }
  const schedule = await tx.feeSchedule.findUnique({
    where: { dealType_version_environment: { dealType: deal.offer.type, version: feeVersion, environment } },
    select: { id: true, payers: true },
  });
  if (!schedule) return { ok: false, code: "FEE_SCHEDULE_MISSING" };
  const kase = await tx.case.findUniqueOrThrow({
    where: { id: deal.offer.caseId },
    select: {
      id: true,
      reference: true,
      amount: true,
      currency: true,
      ownerOrg: { select: { id: true, legalName: true } },
      payments: { select: { amount: true, status: true } },
    },
  });
  // The current balance: the claim total less the debtor payments received (spec §5 balance snapshot).
  const received = computeCaseProgress(
    kase.amount.toString(),
    kase.payments.map((p) => ({ amount: p.amount.toString(), status: p.status })),
  ).totalReceivedCents;
  const balance = (Math.max(Math.round(Number(kase.amount) * 100) - received, 0) / 100).toFixed(2);
  const cp = await tx.organization.findUniqueOrThrow({ where: { id: deal.counterpartyOrgId }, select: { id: true, legalName: true } });
  const orgOf: Record<DealSide, string> = { OWNER: kase.ownerOrg.id, COUNTERPARTY: cp.id };
  const payers = (schedule.payers as { side: DealSide; amount: string; currency: string }[]).map((p) => ({
    side: p.side,
    orgId: orgOf[p.side],
    amount: p.amount,
    currency: p.currency,
  }));
  return {
    ok: true,
    terms: {
      type: deal.offer.type,
      case: { id: kase.id, reference: kase.reference, balance, currency: kase.currency },
      parties: { owner: { orgId: kase.ownerOrg.id, legalName: kase.ownerOrg.legalName }, counterparty: { orgId: cp.id, legalName: cp.legalName } },
      ...neg,
      conditions: CONDITIONS[deal.offer.type],
      feeScheduleVersionId: schedule.id,
      payers,
    },
  };
}

type VersionView = { id: string; n: number; termsHash: string; terms: DealTerms };
type Synced = { ok: true; deal: DealRow; version: VersionView } | TermsRefusal | typeof DEAL_CLOSED;
type Live =
  | { ok: true; deal: DealRow; current: VersionView; changed: null }
  | { ok: true; deal: DealRow; current: VersionView | null; changed: { terms: DealTerms; hash: string } }
  | TermsRefusal
  | typeof DEAL_CLOSED;

// Read only: the deal, its current version and, if the terms rebuilt now (from `neg`, or from the
// current version) differ from it, the changed terms. A closed deal keeps its last version.
async function liveTerms(tx: Tx, dealId: string, environment: AppEnvironment, neg?: Negotiable): Promise<Live> {
  const deal = await tx.deal.findUniqueOrThrow({ where: { id: dealId }, select: DEAL_SELECT });
  const row = deal.currentVersionId
    ? await tx.dealVersion.findUniqueOrThrow({ where: { id: deal.currentVersionId }, select: { id: true, n: true, termsHash: true, terms: true } })
    : null;
  const current = row && { ...row, terms: row.terms as DealTerms };
  const open = OPEN_DEAL.includes(deal.status);
  if (!open && current && !neg) return { ok: true, deal, current, changed: null };
  if (!open) return DEAL_CLOSED;

  const built = await buildTerms(tx, deal, neg ?? pickNegotiable(current!.terms), environment);
  if (!built.ok) return built;
  const hash = termsHash(built.terms);
  if (current && current.termsHash === hash) return { ok: true, deal, current, changed: null };
  return { ok: true, deal, current, changed: { terms: built.terms, hash } };
}

type Closing = "REJECTED" | "WITHDRAWN" | "EXPIRED";

// Ends an open deal before agreement (A17, spec §6): the status, and the pair's U1 grants are revoked
// so nothing shared for the assessment stays readable. Caller holds the Deal row lock. Audited; an
// expiry has no actor.
async function closeDeal(tx: Tx, deal: { id: string; status: DealStatus }, to: Closing, environment: AppEnvironment, by?: { userId: string; acting: Acting }) {
  assertDealTransition(deal.status, to);
  const { offerId, counterpartyOrgId } = await tx.deal.update({ where: { id: deal.id }, data: { status: to }, select: { offerId: true, counterpartyOrgId: true } });
  const grants = await tx.accessGrant.findMany({ where: { offerId, granteeOrgId: counterpartyOrgId, revokedAt: null }, select: { id: true } });
  await tx.accessGrant.updateMany({ where: { id: { in: grants.map((g) => g.id) } }, data: { revokedAt: new Date(), revokedReason: `deal.${to.toLowerCase()}` } });
  await auditTx(tx, {
    actorId: by?.userId,
    action: `deal.${to.toLowerCase()}`,
    entityType: "Deal",
    entityId: deal.id,
    metadata: { revokedGrantIds: grants.map((g) => g.id) },
    environment,
    ...by?.acting,
  });
}

// Lazy expiry: an open deal past its expiresAt closes as EXPIRED the next time anything reads or
// writes it (no scheduler). Locks the deal row; true when the deal is (now) expired.
async function expireIfDue(tx: Tx, dealId: string, environment: AppEnvironment): Promise<boolean> {
  await tx.$queryRaw`SELECT id FROM "Deal" WHERE id = ${dealId} FOR UPDATE`;
  const d = await tx.deal.findUniqueOrThrow({ where: { id: dealId }, select: { id: true, status: true, expiresAt: true } });
  if (!OPEN_DEAL.includes(d.status) || !d.expiresAt || d.expiresAt > new Date()) return d.status === "EXPIRED";
  await closeDeal(tx, d, "EXPIRED", environment);
  return true;
}

// Under a row lock on the deal: if the terms changed, write version n+1 and reopen negotiation. Audited.
async function syncDeal(tx: Tx, dealId: string, userId: string, acting: Acting, environment: AppEnvironment, neg?: Negotiable): Promise<Synced> {
  if (await expireIfDue(tx, dealId, environment)) return DEAL_CLOSED;
  const live = await liveTerms(tx, dealId, environment, neg);
  if (!live.ok) return live;
  const { deal, current, changed } = live;
  if (!changed) return { ok: true, deal, version: live.current };
  const { terms, hash } = changed;

  const n = (current?.n ?? 0) + 1;
  const version = await tx.dealVersion.create({
    data: { dealId, n, termsHash: hash, terms: terms as Prisma.InputJsonValue, createdById: userId },
    select: { id: true, n: true, termsHash: true },
  });
  if (deal.status !== "NEGOTIATING") assertDealTransition(deal.status, "NEGOTIATING");
  const updated = await tx.deal.update({ where: { id: dealId }, data: { currentVersionId: version.id, status: "NEGOTIATING" }, select: DEAL_SELECT });
  await auditTx(tx, {
    actorId: userId,
    action: "deal.version",
    entityType: "Deal",
    entityId: dealId,
    dealVersionId: version.id,
    metadata: { n, termsHash: hash, ...(current && { previousVersionId: current.id }) },
    environment,
    ...acting,
  });
  return { ok: true, deal: updated, version: { ...version, terms } };
}

const pickNegotiable = (t: DealTerms): Negotiable => ({
  price: t.price,
  collection: t.collection,
  packageDocVersionIds: t.packageDocVersionIds,
  documentVersionIds: t.documentVersionIds,
});

async function channelOf(channelId: string) {
  return db.channel.findUniqueOrThrow({ where: { id: channelId }, select: { offerId: true, counterpartyOrgId: true, offer: { select: { type: true, caseId: true } } } });
}

async function channelIdOf({ offerId, counterpartyOrgId }: { offerId: string; counterpartyOrgId: string }) {
  const ch = await db.channel.findUniqueOrThrow({ where: { offerId_counterpartyOrgId: { offerId, counterpartyOrgId } }, select: { id: true } });
  return ch.id;
}

// Either side's owner proposes the negotiable terms in a channel: SELL a price, COLLECT the agency's
// commission, plus the handover package and the document versions the terms rely on (all of this
// case). Opens the channel's deal if there is none; the same terms again make no new version.
export async function proposeTerms(
  userId: string | null,
  orgId: string,
  channelId: string,
  input: unknown,
  environment: AppEnvironment,
): Promise<GuardFailure | typeof INVALID_TERMS | typeof DEAL_CLOSED | typeof OFFER_CLOSED | TermsRefusal | { ok: true; dealId: string; versionId: string; n: number }> {
  const allowed = await guard(userId, "deal.propose", { kind: "channel", channelId, orgId });
  if (!allowed.ok) return allowed;
  const ch = await channelOf(channelId);
  // A buyer's price on a SELL offer is a binding purchase offer (D02): verified identity + representation.
  if (ch.offer.type === "SELL" && orgId === ch.counterpartyOrgId) {
    const binding = await guardAudited(userId, "offer.placeBinding", { kind: "org", orgId }, environment);
    if (!binding.ok) return binding;
  }
  const parsed = proposalSchema.safeParse(input);
  const neg = parsed.success ? negotiable(ch.offer.type, parsed.data) : null;
  if (!neg) return INVALID_TERMS;
  const ids = [...new Set([...neg.packageDocVersionIds, ...neg.documentVersionIds])];

  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(async (tx) => {
        // Another firm's deal on this offer was agreed (U06): this channel takes no new terms.
        if ((await tx.channel.findUniqueOrThrow({ where: { id: channelId }, select: { closedAt: true } })).closedAt) return OFFER_CLOSED;
        if ((await tx.documentVersion.count({ where: { id: { in: ids }, caseId: ch.offer.caseId } })) !== ids.length) return INVALID_TERMS;
        const existing = await tx.deal.findFirst({ where: { offerId: ch.offerId, counterpartyOrgId: ch.counterpartyOrgId, status: { notIn: CLOSED_DEAL } }, select: { id: true } });
        const dealId = existing?.id ?? (await tx.deal.create({ data: { offerId: ch.offerId, counterpartyOrgId: ch.counterpartyOrgId }, select: { id: true } })).id;
        const synced = await syncDeal(tx, dealId, userId!, allowed.acting, environment, neg);
        if (!synced.ok) {
          // Nothing of a refused first proposal stays behind.
          if (!existing) throw new RefusedProposal(synced);
          return synced;
        }
        return { ok: true as const, dealId, versionId: synced.version.id, n: synced.version.n };
      });
    } catch (e) {
      if (e instanceof RefusedProposal) return e.refusal;
      // A concurrent first proposal opened the deal (Deal_one_open_per_channel): use that one.
      if (attempt === 0 && e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") continue;
      throw e;
    }
  }
}

class RefusedProposal extends Error {
  constructor(readonly refusal: TermsRefusal | typeof DEAL_CLOSED) {
    super(refusal.code);
  }
}

async function dealWithChannel(dealId: string) {
  const deal = await db.deal.findFirst({
    where: { id: dealId, offer: { case: { deletedAt: null } } },
    select: { id: true, offerId: true, counterpartyOrgId: true, offer: { select: { caseId: true, type: true } } },
  });
  return deal && { ...deal, channelId: await channelIdOf(deal) };
}

// One side's approval of one exact version. A version that is no longer current (the terms changed,
// here or anywhere they come from) → STALE_VERSION and nothing approved. The first approval sends the
// deal to AWAITING_COUNTERPARTY; the second side's is the final confirmation (confirmDeal, A16).
export async function approveDeal(
  userId: string | null,
  orgId: string,
  dealVersionId: string,
  environment: AppEnvironment,
  idempotencyKey: string = randomUUID(), // the confirmation screen's key, used when this is the final step
): Promise<
  | GuardFailure
  | typeof STALE_VERSION
  | typeof DEAL_CLOSED
  | TermsRefusal
  | { ok: true; status: DealStatus }
  | Awaited<ReturnType<typeof confirmDeal>>
> {
  if (!userId) return { ok: false, code: "UNAUTHENTICATED" };
  const v = await db.dealVersion.findUnique({ where: { id: dealVersionId }, select: { dealId: true } });
  const deal = v && (await dealWithChannel(v.dealId));
  if (!deal) return NOT_FOUND;
  const allowed = await guardAudited(userId, "deal.approve", { kind: "channel", channelId: deal.channelId, orgId }, environment);
  if (!allowed.ok) return allowed;
  const side: DealSide = orgId === deal.counterpartyOrgId ? "COUNTERPARTY" : "OWNER";

  const first = await db.$transaction(async (tx) => {
    // The final step goes to confirmDeal before any terms sync: its fee-schedule and production config
    // checks must answer (FEE_SCHEDULE_CHANGED, CONFIG_NOT_APPROVED), not a new version written here.
    // Agreed meanwhile (a second click that lost the race): confirmDeal answers with the stored result.
    await tx.$queryRaw`SELECT id FROM "Deal" WHERE id = ${deal.id} FOR UPDATE`;
    const now = await tx.deal.findUniqueOrThrow({ where: { id: deal.id }, select: { status: true, currentVersionId: true } });
    if (now.status === "AGREED") return "FINAL" as const;
    if (OPEN_DEAL.includes(now.status) && now.currentVersionId === dealVersionId) {
      const sides = await tx.approval.findMany({ where: { dealVersionId }, select: { side: true } });
      if (approvalStep(sides.map((a) => a.side), side) === "FINAL") return "FINAL" as const;
    }

    const synced = await syncDeal(tx, deal.id, userId, allowed.acting, environment);
    if (!synced.ok) return synced;
    if (!OPEN_DEAL.includes(synced.deal.status)) return DEAL_CLOSED;
    if (synced.version.id !== dealVersionId) return STALE_VERSION;

    const approved = await tx.approval.findMany({ where: { dealVersionId }, select: { side: true } });
    const step = approvalStep(
      approved.map((a) => a.side),
      side,
    );
    if (step === "ALREADY_APPROVED") return { ok: true as const, status: synced.deal.status };
    if (step === "FINAL") return "FINAL" as const;

    await tx.approval.create({
      data: {
        dealVersionId,
        side,
        userId,
        orgId,
        identityVerificationId: allowed.acting.identityVerificationId!,
        representationId: allowed.acting.representationId!,
      },
    });
    assertDealTransition(synced.deal.status, "AWAITING_COUNTERPARTY");
    await tx.deal.update({ where: { id: deal.id }, data: { status: "AWAITING_COUNTERPARTY" } });
    await auditTx(tx, { actorId: userId, action: "deal.approve", entityType: "Deal", entityId: deal.id, dealVersionId, metadata: { side }, environment, ...allowed.acting });
    return { ok: true as const, status: "AWAITING_COUNTERPARTY" as const };
  });
  // The second side's approval is the final confirmation: its own transaction and checks (A16).
  return first === "FINAL" ? confirmDeal(userId, orgId, dealVersionId, idempotencyKey, environment) : first;
}

type Agreed = { ok: true; dealId: string; status: "AGREED"; agreedVersionId: string; feeChargeIds: string[] };

// The final confirmation (A16, spec §6): the second side's approval of the current version commits the
// deal in one transaction, under row locks on the case and then the deal: the approval, AGREED, the
// case's one commitment (Case.activeDealId) and one FeeCharge per payer of the version's fee schedule.
export async function confirmDeal(
  userId: string | null,
  orgId: string,
  dealVersionId: string,
  idempotencyKey: string,
  environment: AppEnvironment,
): Promise<
  | GuardFailure
  | typeof STALE_VERSION
  | typeof DEAL_CLOSED
  | typeof CASE_COMMITTED
  | typeof ACTIVE_COMMITMENT
  | typeof FEE_SCHEDULE_CHANGED
  | TermsRefusal
  | NotReady
  | { ok: false; code: "NOT_FINAL" | "IDEMPOTENCY_KEY_REUSED" }
  | Agreed
> {
  if (!userId) return { ok: false, code: "UNAUTHENTICATED" };
  const v = await db.dealVersion.findUnique({ where: { id: dealVersionId }, select: { dealId: true } });
  const deal = v && (await dealWithChannel(v.dealId));
  if (!deal) return NOT_FOUND;
  const target = { kind: "channel", channelId: deal.channelId, orgId } as const;
  const first = await guardAudited(userId, "deal.approve", target, environment);
  if (!first.ok) return first;
  const side: DealSide = orgId === deal.counterpartyOrgId ? "COUNTERPARTY" : "OWNER";
  // A replay of a confirmation that went through (the response was lost) gets the stored result.
  const replayed = await db.approval.findUnique({ where: { idempotencyKey }, select: { dealVersionId: true, orgId: true } });
  if (replayed && (replayed.dealVersionId !== dealVersionId || replayed.orgId !== orgId)) return { ok: false, code: "IDEMPOTENCY_KEY_REUSED" };
  if (replayed) return agreedResult(db, deal.id, dealVersionId);

  return db.$transaction(async (tx) => {
    // Always the case first, then the deal: confirmations of two deals on one case queue on the case.
    await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${deal.offer.caseId} FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM "Deal" WHERE id = ${deal.id} FOR UPDATE`;
    // Identity, representation and OWNER role again, now that nothing else can commit this case: a
    // revocation or suspension that landed while this call waited refuses it (T06).
    const allowed = await guardAudited(userId, "deal.approve", target, environment);
    if (!allowed.ok) return allowed;
    // A second click that waited for the first one's lock: this side already agreed this version.
    const locked = await tx.deal.findUniqueOrThrow({ where: { id: deal.id }, select: { status: true, agreedVersionId: true, offer: { select: { status: true } } } });
    if (locked.agreedVersionId === dealVersionId && (await tx.approval.count({ where: { dealVersionId, side } }))) return agreedResult(tx, deal.id, dealVersionId);
    // Rejected, withdrawn or expired (closed here if its expiresAt passed): an old confirmation agrees nothing.
    if (!OPEN_DEAL.includes(locked.status) || (await expireIfDue(tx, deal.id, environment))) return DEAL_CLOSED;
    // An agency still holds the mandate (C05): a sale waits until it is settled, nothing is written.
    if (deal.offer.type === "SELL" && (await mandateHeld(tx, deal.offer.caseId))) return ACTIVE_COMMITMENT;
    // The case already has its one commitment (another deal won): nothing is written.
    const { activeDealId } = await tx.case.findUniqueOrThrow({ where: { id: deal.offer.caseId }, select: { activeDealId: true } });
    if (activeDealId) return activeDealId === deal.id ? DEAL_CLOSED : CASE_COMMITTED;
    // A closed offer cannot be agreed any more.
    if (locked.offer.status !== "PUBLISHED") return DEAL_CLOSED;
    // In production every item of the module must be ready (E04: the list /admin/pripravenost shows).
    // The fee schedule the other side approved must still be D1's active one; both checked before the
    // terms sync, which would otherwise just write a new version.
    const confirmed = (await tx.dealVersion.findUniqueOrThrow({ where: { id: dealVersionId }, select: { terms: true } })).terms as DealTerms;
    const notReady = await productionGate(tx, confirmed.type === "SELL" ? "sell" : "collect", environment);
    if (notReady) return notReady;
    const schedule = await activeFeeSchedule(tx, confirmed.type, environment);
    if (schedule?.id !== confirmed.feeScheduleVersionId) return FEE_SCHEDULE_CHANGED;

    const synced = await syncDeal(tx, deal.id, userId, allowed.acting, environment);
    if (!synced.ok) return synced;
    if (!OPEN_DEAL.includes(synced.deal.status)) return DEAL_CLOSED;
    if (synced.version.id !== dealVersionId) return STALE_VERSION;

    const approved = await tx.approval.findMany({ where: { dealVersionId }, select: { side: true } });
    if (approvalStep(approved.map((a) => a.side), side) !== "FINAL") return { ok: false as const, code: "NOT_FINAL" as const };

    const { terms } = synced.version;
    await tx.approval.create({
      data: {
        dealVersionId,
        side,
        userId,
        orgId,
        identityVerificationId: allowed.acting.identityVerificationId!,
        representationId: allowed.acting.representationId!,
        idempotencyKey,
      },
    });
    assertDealTransition(synced.deal.status, "AGREED");
    await tx.deal.update({ where: { id: deal.id }, data: { status: "AGREED", agreedVersionId: dealVersionId, agreedAt: new Date() } });
    await tx.case.update({ where: { id: deal.offer.caseId }, data: { activeDealId: deal.id } });
    // U06: the offer closes for everyone else, and so do the other firms' channels (their history stays).
    const closedAt = new Date();
    await tx.offer.update({ where: { id: deal.offerId }, data: { status: "CLOSED", closedAt } });
    await tx.channel.updateMany({ where: { offerId: deal.offerId, counterpartyOrgId: { not: deal.counterpartyOrgId }, closedAt: null }, data: { closedAt } });
    const feeChargeIds: string[] = [];
    for (const p of terms.payers) {
      const charge = await tx.feeCharge.create({
        data: { kind: "TRANSACTION", dealId: deal.id, payerOrgId: p.orgId, amount: p.amount, currency: p.currency, vatPct: schedule.vatPct, feeScheduleVersionId: schedule.id },
        select: { id: true },
      });
      feeChargeIds.push(charge.id);
    }
    feeChargeIds.sort();
    await auditTx(tx, {
      actorId: userId,
      action: "deal.agree",
      entityType: "Deal",
      entityId: deal.id,
      dealVersionId,
      metadata: { side, feeChargeIds, idempotencyKey },
      environment,
      ...allowed.acting,
    });
    return { ok: true as const, dealId: deal.id, status: "AGREED" as const, agreedVersionId: dealVersionId, feeChargeIds };
  });
}

// D1's active schedule for the deal type; null when D1 or the row is missing (or D1 unapproved in production).
async function activeFeeSchedule(tx: Tx, type: DealType, environment: AppEnvironment) {
  let version: number;
  try {
    version = (await getConfig("d1", environment)).feeScheduleVersion[type];
  } catch (e) {
    if (e instanceof ConfigMissing || e instanceof ConfigNotApproved) return null;
    throw e;
  }
  return tx.feeSchedule.findUnique({
    where: { dealType_version_environment: { dealType: type, version, environment } },
    select: { id: true, status: true, vatPct: true },
  });
}

async function agreedResult(client: Tx, dealId: string, agreedVersionId: string): Promise<Agreed> {
  const charges = await client.feeCharge.findMany({ where: { dealId }, select: { id: true }, orderBy: { id: "asc" } });
  return { ok: true, dealId, status: "AGREED", agreedVersionId, feeChargeIds: charges.map((c) => c.id) };
}

export type ConfirmationScreen = {
  dealId: string;
  channelId: string;
  status: DealStatus;
  version: { id: string; n: number; termsHash: string };
  side: DealSide;
  type: DealType;
  case: { reference: string; balance: string; currency: string };
  // U06: what the case card shows owed today (principal + interest + costs); null while a repo rate is missing.
  owed: { principal: string; lateInterest: string; interest: string; costs: string; total: string } | null;
  counterparty: { pseudonym: string; legalName?: string }; // the other side, from the reader's view
  price: DealTerms["price"];
  collection: DealTerms["collection"];
  package: { id: string; docType: string; version: number }[];
  conditions: string[];
  documents: { id: string; docType: string; version: number }[];
  payers: { side: DealSide; mine: boolean; amount: string; currency: string }[];
  approved: { mine: boolean; theirs: boolean };
  proposedByMe: boolean; // the reader's side wrote the current version: only it may withdraw (A17, U12)
  completesDeal: boolean; // this side's approval would be the final confirmation
  stale: boolean; // the terms changed since this version: the fields show them now, a new version is needed before approval
};

// What the confirmation screen shows (A15): the current version's terms, from the reader's side.
// Read only: a change since the current version shows as `stale` (no version is written here). The
// other side's legal name only on the final-approval screen (U2) of a person who may approve, and
// only when Config.d3.revealPartiesAt = U2_CONFIRMATION; contacts never.
export async function readConfirmation(
  userId: string | null,
  orgId: string,
  dealId: string,
  environment: AppEnvironment,
): Promise<GuardFailure | TermsRefusal | typeof DEAL_CLOSED | { ok: true; screen: ConfirmationScreen }> {
  if (!userId) return { ok: false, code: "UNAUTHENTICATED" };
  const deal = await dealWithChannel(dealId);
  if (!deal) return NOT_FOUND;
  const allowed = await guard(userId, "deal.read", { kind: "channel", channelId: deal.channelId, orgId });
  if (!allowed.ok) return allowed;
  const side: DealSide = orgId === deal.counterpartyOrgId ? "COUNTERPARTY" : "OWNER";

  const live = await db.$transaction(async (tx) => {
    await expireIfDue(tx, deal.id, environment);
    return liveTerms(tx, deal.id, environment);
  });
  if (!live.ok) return live;
  const version = live.current!; // every deal is created with its first version
  const stale = live.changed !== null;
  const terms = live.changed?.terms ?? version.terms;
  const sides = stale ? [] : (await db.approval.findMany({ where: { dealVersionId: version.id }, select: { side: true } })).map((a) => a.side);
  const docs = await db.documentVersion.findMany({
    where: { id: { in: [...terms.packageDocVersionIds, ...terms.documentVersionIds] } },
    select: { id: true, docType: true, version: true },
  });
  const doc = (id: string) => docs.find((d) => d.id === id)!;
  const other = side === "OWNER" ? terms.parties.counterparty : terms.parties.owner;
  const mine = sides.includes(side);
  const theirs = sides.some((s) => s !== side);
  const completesDeal = OPEN_DEAL.includes(live.deal.status) && !mine && theirs;
  // After U3 (handover done) both sides see each other's legal name (U06).
  const reveal =
    live.deal.status === "HANDED_OVER" ||
    (completesDeal &&
      (await guard(userId, "deal.approve", { kind: "channel", channelId: deal.channelId, orgId })).ok &&
      (await revealParties(environment)));
  const interest = await caseInterest(db, deal.offer.caseId, pragueToday());
  const kc = (h: number) => (h / 100).toFixed(2);
  const owed = interest.ok
    ? { principal: kc(interest.balance.principal), lateInterest: kc(interest.balance.lateInterest), interest: kc(interest.balance.interest), costs: kc(interest.balance.costs), total: kc(interest.balance.total) }
    : null;

  return {
    ok: true,
    screen: {
      dealId: deal.id,
      channelId: deal.channelId,
      status: live.deal.status,
      version: { id: version.id, n: version.n, termsHash: version.termsHash },
      side,
      type: terms.type,
      case: { reference: terms.case.reference, balance: terms.case.balance, currency: terms.case.currency },
      owed,
      counterparty: { pseudonym: orgPseudonym(other.orgId), ...(reveal && { legalName: other.legalName }) },
      price: terms.price,
      collection: terms.collection,
      package: terms.packageDocVersionIds.map(doc),
      conditions: terms.conditions,
      documents: terms.documentVersionIds.map(doc),
      payers: terms.payers.map((p) => ({ side: p.side, mine: p.side === side, amount: p.amount, currency: p.currency })),
      approved: { mine, theirs },
      proposedByMe: (await proposerSide(db, version.id, deal.counterpartyOrgId)) === side,
      completesDeal,
      stale,
    },
  };
}

// Unreadable D3 (missing, or not approved in production) reveals nothing.
async function revealParties(environment: AppEnvironment): Promise<boolean> {
  try {
    return (await getConfig("d3", environment)).revealPartiesAt === "U2_CONFIRMATION";
  } catch (e) {
    if (e instanceof ConfigMissing || e instanceof ConfigNotApproved) return false;
    throw e;
  }
}

// Either side's owner rejects the deal (A17); before AGREED only. Closes it and the pair's U1 grants.
export function rejectDeal(userId: string | null, orgId: string, dealId: string, environment: AppEnvironment) {
  return endDeal(userId, orgId, dealId, "REJECTED", environment);
}

// The proposer (the side that wrote the current version) withdraws its proposal (A17); before AGREED only.
export function withdrawDeal(userId: string | null, orgId: string, dealId: string, environment: AppEnvironment) {
  return endDeal(userId, orgId, dealId, "WITHDRAWN", environment);
}

// The side that wrote a version: its author is a member of the counterparty firm or not (A17).
async function proposerSide(tx: Tx, versionId: string, counterpartyOrgId: string): Promise<DealSide> {
  const { createdById } = await tx.dealVersion.findUniqueOrThrow({ where: { id: versionId }, select: { createdById: true } });
  return (await tx.membership.count({ where: { userId: createdById, organizationId: counterpartyOrgId } })) > 0 ? "COUNTERPARTY" : "OWNER";
}

async function endDeal(
  userId: string | null,
  orgId: string,
  dealId: string,
  to: "REJECTED" | "WITHDRAWN",
  environment: AppEnvironment,
): Promise<GuardFailure | typeof DEAL_CLOSED | { ok: false; code: "NOT_PROPOSER" } | { ok: true; status: DealStatus }> {
  if (!userId) return { ok: false, code: "UNAUTHENTICATED" };
  const deal = await dealWithChannel(dealId);
  if (!deal) return NOT_FOUND;
  const allowed = await guard(userId, "deal.propose", { kind: "channel", channelId: deal.channelId, orgId });
  if (!allowed.ok) return allowed;
  const side: DealSide = orgId === deal.counterpartyOrgId ? "COUNTERPARTY" : "OWNER";

  return db.$transaction(async (tx) => {
    if (await expireIfDue(tx, deal.id, environment)) return DEAL_CLOSED;
    const d = await tx.deal.findUniqueOrThrow({ where: { id: deal.id }, select: { id: true, status: true, currentVersionId: true } });
    if (!OPEN_DEAL.includes(d.status)) return DEAL_CLOSED;
    if (to === "WITHDRAWN") {
      if ((await proposerSide(tx, d.currentVersionId!, deal.counterpartyOrgId)) !== side) return { ok: false as const, code: "NOT_PROPOSER" as const };
    }
    await closeDeal(tx, d, to, environment, { userId, acting: allowed.acting });
    return { ok: true as const, status: to };
  });
}

// The channel's deal that is not closed, for a link from the channel page.
export async function channelDeal(userId: string | null, orgId: string, channelId: string): Promise<string | null> {
  const allowed = await guard(userId, "deal.read", { kind: "channel", channelId, orgId });
  if (!allowed.ok) return null;
  const ch = await channelOf(channelId);
  const deal = await db.deal.findFirst({ where: { offerId: ch.offerId, counterpartyOrgId: ch.counterpartyOrgId, status: { notIn: CLOSED_DEAL } }, select: { id: true } });
  return deal?.id ?? null;
}

// Documents of the case the owner's side may put into the package or the terms (none for the other side).
export async function proposableDocuments(userId: string | null, orgId: string, channelId: string) {
  const allowed = await guard(userId, "deal.propose", { kind: "channel", channelId, orgId });
  if (!allowed.ok) return [];
  const ch = await channelOf(channelId);
  if (orgId === ch.counterpartyOrgId) return [];
  return db.documentVersion.findMany({
    where: { caseId: ch.offer.caseId, supersededAt: null },
    select: { id: true, docType: true, version: true },
    orderBy: { createdAt: "asc" },
  });
}

export type ProposalRow = {
  dealId: string;
  agency: string; // pseudonym before U2 (spec §7)
  status: DealStatus;
  approvedByOwner: boolean; // the owner approved the current version: the badge says who must act (U10)
  versionId: string;
  n: number;
  collection: DealTerms["collection"];
  price: DealTerms["price"];
  proposedAt: Date; // the first version
  updatedAt: Date; // the current version
};

// The owner's comparison of every proposal on its offer (C02): one row per deal that is not closed,
// its current version's terms and when it was first proposed and last changed, oldest first. Read only.
export async function compareProposals(
  userId: string | null,
  orgId: string,
  offerId: string,
): Promise<GuardFailure | { ok: true; type: DealType; proposals: ProposalRow[] }> {
  const offer = await db.offer.findFirst({ where: { id: offerId, case: { deletedAt: null } }, select: { type: true, caseId: true, case: { select: { ownerOrgId: true } } } });
  if (!offer || offer.case.ownerOrgId !== orgId) return NOT_FOUND;
  const allowed = await guard(userId, "deal.read", { kind: "case", caseId: offer.caseId });
  if (!allowed.ok) return allowed;
  const deals = await db.deal.findMany({
    where: { offerId, status: { notIn: CLOSED_DEAL }, currentVersionId: { not: null } },
    select: { id: true, status: true, counterpartyOrgId: true, currentVersionId: true, versions: { select: { id: true, n: true, terms: true, createdAt: true, approvals: { select: { side: true } } }, orderBy: { n: "asc" } } },
  });
  const proposals = deals.map((d) => {
    const current = d.versions.find((v) => v.id === d.currentVersionId)!;
    const terms = current.terms as DealTerms;
    return {
      dealId: d.id,
      agency: orgPseudonym(d.counterpartyOrgId),
      status: d.status,
      approvedByOwner: current.approvals.some((a) => a.side === "OWNER"),
      versionId: current.id,
      n: current.n,
      collection: terms.collection,
      price: terms.price,
      proposedAt: d.versions[0].createdAt,
      updatedAt: current.createdAt,
    };
  });
  proposals.sort((a, b) => a.proposedAt.getTime() - b.proposedAt.getTime());
  return { ok: true, type: offer.type, proposals };
}

// The owner picks one proposal to go on with (C02): it opens that deal's confirmation screen. Picking
// is not approving: it writes nothing and reserves nothing, the other proposals stay open.
export async function pickProposal(
  userId: string | null,
  orgId: string,
  dealId: string,
): Promise<GuardFailure | typeof DEAL_CLOSED | typeof CASE_COMMITTED | { ok: true; dealId: string; versionId: string }> {
  const deal = await db.deal.findFirst({
    where: { id: dealId, offer: { case: { deletedAt: null } } },
    select: { status: true, currentVersionId: true, offer: { select: { caseId: true, case: { select: { ownerOrgId: true, activeDealId: true } } } } },
  });
  if (!deal || deal.offer.case.ownerOrgId !== orgId) return NOT_FOUND;
  const allowed = await guard(userId, "deal.propose", { kind: "case", caseId: deal.offer.caseId });
  if (!allowed.ok) return allowed;
  const { activeDealId } = deal.offer.case;
  if (activeDealId && activeDealId !== dealId) return CASE_COMMITTED;
  if (CLOSED_DEAL.includes(deal.status) || !deal.currentVersionId) return DEAL_CLOSED;
  return { ok: true, dealId, versionId: deal.currentVersionId };
}

// The counterparty firm's own open proposal on an offer (C02, the agency's offer page). Read only.
export async function ownProposal(userId: string | null, orgId: string, offerId: string) {
  const ch = await db.channel.findUnique({ where: { offerId_counterpartyOrgId: { offerId, counterpartyOrgId: orgId } }, select: { id: true } });
  if (!ch || !(await guard(userId, "deal.read", { kind: "channel", channelId: ch.id, orgId })).ok) return null;
  const deal = await db.deal.findFirst({
    where: { offerId, counterpartyOrgId: orgId, status: { notIn: CLOSED_DEAL } },
    select: { id: true, status: true, currentVersionId: true },
  });
  if (!deal?.currentVersionId) return null;
  const v = await db.dealVersion.findUniqueOrThrow({ where: { id: deal.currentVersionId }, select: { n: true, terms: true } });
  return { dealId: deal.id, status: deal.status, n: v.n, collection: (v.terms as DealTerms).collection };
}
