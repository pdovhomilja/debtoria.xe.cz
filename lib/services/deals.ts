import { Prisma, type AppEnvironment, type DealSide, type DealStatus, type DealType } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx } from "@/lib/audit";
import { ConfigMissing, ConfigNotApproved, getConfig } from "@/lib/config";
import { OPEN_DEAL, approvalStep, assertDealTransition } from "@/lib/domain/deal-machine";
import { computeCaseProgress } from "@/lib/domain/payments-progress";
import { CONDITIONS, negotiable, orgPseudonym, proposalSchema, termsHash, type DealTerms } from "@/lib/domain/deal-terms";
import { guard, guardAudited, type Acting, type GuardFailure } from "@/lib/services/guard";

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

type TermsRefusal = { ok: false; code: "CONFIG_NOT_APPROVED" | "FEE_SCHEDULE_MISSING" };
type Tx = Prisma.TransactionClient;
type Negotiable = Pick<DealTerms, "price" | "collection" | "packageDocVersionIds" | "documentVersionIds">;
type DealRow = { id: string; status: DealStatus; currentVersionId: string | null; counterpartyOrgId: string; offer: { type: DealType; caseId: string } };

const DEAL_SELECT = { id: true, status: true, currentVersionId: true, counterpartyOrgId: true, offer: { select: { type: true, caseId: true } } } as const;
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

// Under a row lock on the deal: if the terms changed, write version n+1 and reopen negotiation. Audited.
async function syncDeal(tx: Tx, dealId: string, userId: string, acting: Acting, environment: AppEnvironment, neg?: Negotiable): Promise<Synced> {
  await tx.$queryRaw`SELECT id FROM "Deal" WHERE id = ${dealId} FOR UPDATE`;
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
): Promise<GuardFailure | typeof INVALID_TERMS | typeof DEAL_CLOSED | TermsRefusal | { ok: true; dealId: string; versionId: string; n: number }> {
  const allowed = await guard(userId, "deal.propose", { kind: "channel", channelId, orgId });
  if (!allowed.ok) return allowed;
  const ch = await channelOf(channelId);
  const parsed = proposalSchema.safeParse(input);
  const neg = parsed.success ? negotiable(ch.offer.type, parsed.data) : null;
  if (!neg) return INVALID_TERMS;
  const ids = [...new Set([...neg.packageDocVersionIds, ...neg.documentVersionIds])];

  for (let attempt = 0; ; attempt++) {
    try {
      return await db.$transaction(async (tx) => {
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
  const deal = await db.deal.findFirst({ where: { id: dealId, offer: { case: { deletedAt: null } } }, select: { id: true, offerId: true, counterpartyOrgId: true } });
  return deal && { ...deal, channelId: await channelIdOf(deal) };
}

// One side's approval of one exact version. A version that is no longer current (the terms changed,
// here or anywhere they come from) → STALE_VERSION and nothing approved. The first approval sends the
// deal to AWAITING_COUNTERPARTY; the second side's is the final confirmation (A16).
export async function approveDeal(
  userId: string | null,
  orgId: string,
  dealVersionId: string,
  environment: AppEnvironment,
): Promise<
  | GuardFailure
  | typeof STALE_VERSION
  | typeof DEAL_CLOSED
  | TermsRefusal
  | { ok: false; code: "NOT_IMPLEMENTED" }
  | { ok: true; status: DealStatus }
> {
  if (!userId) return { ok: false, code: "UNAUTHENTICATED" };
  const v = await db.dealVersion.findUnique({ where: { id: dealVersionId }, select: { dealId: true } });
  const deal = v && (await dealWithChannel(v.dealId));
  if (!deal) return NOT_FOUND;
  const allowed = await guardAudited(userId, "deal.approve", { kind: "channel", channelId: deal.channelId, orgId }, environment);
  if (!allowed.ok) return allowed;
  const side: DealSide = orgId === deal.counterpartyOrgId ? "COUNTERPARTY" : "OWNER";

  return db.$transaction(async (tx) => {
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
    if (step === "FINAL") return { ok: false as const, code: "NOT_IMPLEMENTED" as const };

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
}

export type ConfirmationScreen = {
  dealId: string;
  channelId: string;
  status: DealStatus;
  version: { id: string; n: number; termsHash: string };
  side: DealSide;
  type: DealType;
  case: { reference: string; balance: string; currency: string };
  counterparty: { pseudonym: string; legalName?: string }; // the other side, from the reader's view
  price: DealTerms["price"];
  collection: DealTerms["collection"];
  package: { id: string; docType: string; version: number }[];
  conditions: string[];
  documents: { id: string; docType: string; version: number }[];
  payers: { side: DealSide; mine: boolean; amount: string; currency: string }[];
  approved: { mine: boolean; theirs: boolean };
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

  const live = await db.$transaction((tx) => liveTerms(tx, deal.id, environment));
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
  const reveal =
    completesDeal &&
    (await guard(userId, "deal.approve", { kind: "channel", channelId: deal.channelId, orgId })).ok &&
    (await revealParties(environment));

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
      counterparty: { pseudonym: orgPseudonym(other.orgId), ...(reveal && { legalName: other.legalName }) },
      price: terms.price,
      collection: terms.collection,
      package: terms.packageDocVersionIds.map(doc),
      conditions: terms.conditions,
      documents: terms.documentVersionIds.map(doc),
      payers: terms.payers.map((p) => ({ side: p.side, mine: p.side === side, amount: p.amount, currency: p.currency })),
      approved: { mine, theirs },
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
