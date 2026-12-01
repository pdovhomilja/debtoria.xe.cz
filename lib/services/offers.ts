import { z } from "zod";
import { DebtorKind, Prisma, type AppEnvironment, type DealType, type EvidenceLevel } from "@prisma/client";
import { db } from "@/lib/db";
import { productionGate, type NotReady } from "@/lib/services/readiness";
import { auditTx, withAudit } from "@/lib/audit";
import { ConfigMissing, ConfigNotApproved, getConfig, moduleEnabled, type PanelModule } from "@/lib/config";
import { agencyAdmitted, entryVerdict } from "@/lib/domain/agency-entry";
import { assertOfferTransition } from "@/lib/domain/offer-machine";
import { buildOfferSummary, evidenceLabelsAllowed, matchesFilter, projectOffer, type OfferFilter, type OfferSummary, type OfferView } from "@/lib/domain/offer-projection";
import { guard, guardAudited, type GuardFailure } from "@/lib/services/guard";
import { caseInterest, pragueToday } from "@/lib/services/interest";
import { readBalance } from "@/lib/services/debtor-payments";
import { proposeTerms } from "@/lib/services/deals";

type Refused = GuardFailure | { ok: false; code: "FEATURE_DISABLED" };
type EntryRefused = { ok: false; code: "ENTRY_RULE" | "MISSING_REPO_RATE" | "EVIDENCE_LEVEL" };
const DISABLED = { ok: false, code: "FEATURE_DISABLED" } as const;
const NOT_FOUND = { ok: false, code: "NOT_FOUND" } as const;

const MODULE: Record<DealType, PanelModule> = { COLLECT: "collect", SELL: "sell" };

// The D4 rule (Config.d4). Missing or unapproved = no rule, so nothing passes it ("při nejasnosti nepředat").
export async function entryRule(environment: AppEnvironment) {
  try {
    return await getConfig("d4", environment);
  } catch (e) {
    if (e instanceof ConfigMissing || e instanceof ConfigNotApproved) return null;
    throw e;
  }
}

// COLLECT offers are seen only by the case owner and by agencies support approved (C01).
async function seesCollect(orgId: string, ownerOrgId: string) {
  if (orgId === ownerOrgId) return true;
  const agency = await db.agency.findUnique({ where: { organizationId: orgId }, select: { status: true } });
  return agencyAdmitted(agency?.status);
}

// Publishes the case's U0 offer of this type (DRAFT → PUBLISHED), or returns the one already
// published. SELL needs a verified acting person. COLLECT ("Hledat agenturu", C01) needs the owner
// role and the D4 entry rule: the minimum stage, or the owner's instruction recorded on the offer and
// in the audit; it keeps the card's current balance. The summary is built by whitelist (lib/domain/offer-projection.ts).
// SELL ("Prodat", D01) may carry the owner's evidence label, within evidenceLabelsAllowed; it is audited.
export async function publishOffer(
  userId: string | null,
  caseId: string,
  type: DealType,
  environment: AppEnvironment,
  opts: { clientInstruction?: boolean; evidenceLevel?: EvidenceLevel } = {},
): Promise<Refused | EntryRefused | { ok: true; offerId: string }> {
  const allowed = await guardAudited(userId, type === "SELL" ? "offer.publishSell" : "offer.publishCollect", { kind: "case", caseId }, environment);
  if (!allowed.ok) return allowed;
  if (!(await moduleEnabled(MODULE[type], environment))) return DISABLED;

  const findOpen = () => db.offer.findFirst({ where: { caseId, type, status: { not: "CLOSED" } }, select: { id: true, status: true } });
  const open = await findOpen();
  if (open?.status === "PUBLISHED") return { ok: true, offerId: open.id };
  if (open) assertOfferTransition(open.status, "PUBLISHED");

  const kase = await db.case.findUniqueOrThrow({
    where: { id: caseId },
    select: {
      ownerOrgId: true,
      manageStage: true,
      amount: true,
      currency: true,
      dueDate: true,
      debtorKind: true,
      disputeState: true,
      debtor: { select: { address: true } },
      _count: { select: { evidence: true, versions: true } },
    },
  });
  const clientInstruction = type === "COLLECT" && opts.clientInstruction === true;
  const evidence = { disputeState: kase.disputeState, evidenceCount: kase._count.evidence + kase._count.versions };
  const label = type === "SELL" ? opts.evidenceLevel : undefined;
  if (label && !evidenceLabelsAllowed(evidence).includes(label)) return { ok: false, code: "EVIDENCE_LEVEL" };
  let balance: string | null = null;
  if (type === "COLLECT") {
    const rule = await entryRule(environment);
    if (!rule || !entryVerdict(rule, { manageStage: kase.manageStage, clientInstruction }, "PUBLISH").ok) return { ok: false, code: "ENTRY_RULE" };
    const computed = await caseInterest(db, caseId, pragueToday());
    if (!computed.ok) return { ok: false, code: "MISSING_REPO_RATE" };
    balance = (computed.balance.total / 100).toFixed(2);
  }
  const now = new Date();
  const { summary, evidenceLevel } = buildOfferSummary(
    {
      amount: balance ?? kase.amount.toString(),
      currency: kase.currency,
      dueDate: kase.dueDate,
      debtorKind: kase.debtorKind,
      debtorAddress: kase.debtor.address,
      ...evidence,
    },
    now,
    label,
  );
  const data = { summary, evidenceLevel, status: "PUBLISHED" as const, publishedById: userId!, publishedAt: now, balance, clientInstructionAt: clientInstruction ? now : null };

  try {
    const published = await withAudit(async (tx) => {
      const offer = open
        ? await tx.offer.update({ where: { id: open.id, status: "DRAFT" }, data, select: { id: true } })
        : await tx.offer.create({ data: { caseId, type, ...data }, select: { id: true } });
      return {
        result: { ok: true as const, offerId: offer.id },
        audit: {
          actorId: userId!,
          action: `offer.publish${type === "SELL" ? "Sell" : "Collect"}`,
          entityType: "Offer",
          entityId: offer.id,
          environment,
          ...allowed.acting,
          ...(clientInstruction && { metadata: { clientInstruction: true } }),
          ...(label && { metadata: { evidenceLevel: label } }),
        },
      };
    });
    if (type === "SELL") await notifyWanted(published.offerId, summary, kase.ownerOrgId);
    return published;
  } catch (e) {
    // A concurrent publish got there first: P2002 on Offer_one_open_per_case_type (create) or
    // P2025 when the draft was already published (update). Return the offer it published.
    if (e instanceof Prisma.PrismaClientKnownRequestError && (e.code === "P2002" || e.code === "P2025")) {
      const winner = await findOpen();
      if (winner?.status === "PUBLISHED") return { ok: true, offerId: winner.id };
    }
    throw e;
  }
}

// What the "Prodat" form on the card offers: the labels the owner may choose and the derived one.
export async function sellLabels(
  userId: string | null,
  caseId: string,
  environment: AppEnvironment,
): Promise<Refused | { ok: true; allowed: EvidenceLevel[]; suggested: EvidenceLevel }> {
  const allowed = await guard(userId, "offer.publishSell", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  if (!(await moduleEnabled("sell", environment))) return DISABLED;
  const kase = await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { disputeState: true, _count: { select: { evidence: true, versions: true } } } });
  const labels = evidenceLabelsAllowed({ disputeState: kase.disputeState, evidenceCount: kase._count.evidence + kase._count.versions });
  return { ok: true, allowed: labels, suggested: labels.includes("DOCUMENTED") ? "DOCUMENTED" : labels[0] };
}

// PUBLISHED → CLOSED (or DRAFT → CLOSED), by the case owner. Closing twice, or concurrently, is a no-op.
export async function closeOffer(userId: string | null, offerId: string, environment: AppEnvironment): Promise<Refused | { ok: true }> {
  const offer = await db.offer.findUnique({ where: { id: offerId }, select: { caseId: true, status: true } });
  if (!offer) return userId ? NOT_FOUND : { ok: false, code: "UNAUTHENTICATED" };
  const allowed = await guardAudited(userId, "offer.close", { kind: "case", caseId: offer.caseId }, environment);
  if (!allowed.ok) return allowed;
  if (offer.status === "CLOSED") return { ok: true };
  assertOfferTransition(offer.status, "CLOSED");
  try {
    return await withAudit(async (tx) => {
      await tx.offer.update({ where: { id: offerId, status: { not: "CLOSED" } }, data: { status: "CLOSED", closedAt: new Date() } });
      return { result: { ok: true as const }, audit: { actorId: userId!, action: "offer.close", entityType: "Offer", entityId: offerId, environment, ...allowed.acting } };
    });
  } catch (e) {
    // A concurrent close got there first (P2025): closing twice is a no-op.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2025") return { ok: true };
    throw e;
  }
}

const PUBLISHED = (type?: DealType) => ({ status: "PUBLISHED" as const, case: { deletedAt: null }, ...(type && { type }) });
const VIEW_SELECT = (orgId: string) =>
  ({
    id: true,
    type: true,
    publishedAt: true,
    summary: true,
    case: { select: { ownerOrgId: true } },
    channels: { where: { counterpartyOrgId: orgId }, select: { id: true } },
  }) satisfies Prisma.OfferSelect;

// Offers with a listing ad ordered (D01): Order(LISTING_AD).ref = offerId. The ad lasts while the offer is published.
async function highlightedIds(offerIds: string[]): Promise<Set<string>> {
  if (offerIds.length === 0) return new Set();
  const ads = await db.order.findMany({ where: { kind: "LISTING_AD", ref: { in: offerIds } }, select: { ref: true } });
  return new Set(ads.map((a) => a.ref));
}

// U0 listing for a marketplace participant acting for orgId: whitelisted summaries only.
export async function listOffers(
  userId: string | null,
  orgId: string,
  type: DealType,
  environment: AppEnvironment,
  filter: OfferFilter = {},
): Promise<Refused | { ok: true; offers: OfferView[] }> {
  const allowed = await guard(userId, "offer.view", { kind: "org", orgId });
  if (!allowed.ok) return allowed;
  if (!(await moduleEnabled(MODULE[type], environment))) return DISABLED;
  const agency = type === "COLLECT" ? await db.agency.findUnique({ where: { organizationId: orgId }, select: { status: true } }) : null;
  const where = type === "COLLECT" && !agencyAdmitted(agency?.status) ? { ...PUBLISHED(type), case: { deletedAt: null, ownerOrgId: orgId } } : PUBLISHED(type);
  const rows = await db.offer.findMany({ where, select: VIEW_SELECT(orgId), orderBy: { publishedAt: "desc" } });
  const ads = await highlightedIds(rows.map((r) => r.id));
  const now = new Date();
  const offers = rows
    .map((r) => projectOffer(r, { viewerOrgId: orgId, interested: r.channels.length > 0, highlighted: ads.has(r.id) }, now))
    .filter((o) => matchesFilter(o.summary, filter));
  // Highlighted offers first (D01), each group newest first.
  return { ok: true, offers: [...offers.filter((o) => o.highlighted), ...offers.filter((o) => !o.highlighted)] };
}

// A closed offer stays readable for the two firms of the deal that closed it at AGREED (U06).
const WON = { status: { in: ["AGREED", "HANDING_OVER", "HANDED_OVER"] } } satisfies Prisma.DealWhereInput;
const wonBy = (orgId: string) =>
  ({ status: "CLOSED", case: { deletedAt: null }, deals: { some: { ...WON, OR: [{ counterpartyOrgId: orgId }, { offer: { case: { ownerOrgId: orgId } } }] } } }) satisfies Prisma.OfferWhereInput;

// One published offer's U0 view, or a closed one to the firms of its agreed deal. A draft, another
// closed or an unknown offer is NOT_FOUND.
export async function readOffer(
  userId: string | null,
  orgId: string,
  offerId: string,
  environment: AppEnvironment,
): Promise<Refused | { ok: false; code: "NOT_FOUND" } | { ok: true; offer: OfferView }> {
  const allowed = await guard(userId, "offer.view", { kind: "org", orgId });
  if (!allowed.ok) return allowed;
  const row = await db.offer.findFirst({ where: { id: offerId, OR: [PUBLISHED(), wonBy(orgId)] }, select: VIEW_SELECT(orgId) });
  if (!row || (row.type === "COLLECT" && !(await seesCollect(orgId, row.case.ownerOrgId)))) return NOT_FOUND;
  if (!(await moduleEnabled(MODULE[row.type], environment))) return DISABLED;
  const highlighted = (await highlightedIds([row.id])).has(row.id);
  return { ok: true, offer: projectOffer(row, { viewerOrgId: orgId, interested: row.channels.length > 0, highlighted }, new Date()) };
}

// U06: the case card's balance of an offer's case, for the owner's offer screens; null for anyone else.
export async function offerBalance(userId: string | null, orgId: string, offerId: string) {
  const offer = await db.offer.findFirst({ where: { id: offerId, case: { ownerOrgId: orgId, deletedAt: null } }, select: { caseId: true, case: { select: { currency: true } } } });
  if (!offer) return null;
  const r = await readBalance(userId, offer.caseId);
  return r.ok ? { owed: r.value, currency: offer.case.currency } : null;
}

// "Mám zájem": opens the one channel between this offer and the counterparty firm. Repeated or
// concurrent clicks return the same channel. It creates nothing chargeable (T12).
export async function expressInterest(
  userId: string | null,
  orgId: string,
  offerId: string,
  environment: AppEnvironment,
): Promise<Refused | { ok: false; code: "NOT_FOUND" | "OWN_OFFER" } | { ok: true; channelId: string }> {
  const allowed = await guard(userId, "offer.interest", { kind: "org", orgId });
  if (!allowed.ok) return allowed;
  const offer = await db.offer.findFirst({ where: { id: offerId, ...PUBLISHED() }, select: { type: true, case: { select: { ownerOrgId: true } } } });
  if (!offer || (offer.type === "COLLECT" && !(await seesCollect(orgId, offer.case.ownerOrgId)))) return NOT_FOUND;
  if (!(await moduleEnabled(MODULE[offer.type], environment))) return DISABLED;
  if (offer.case.ownerOrgId === orgId) return { ok: false, code: "OWN_OFFER" };

  const existing = () => db.channel.findUnique({ where: { offerId_counterpartyOrgId: { offerId, counterpartyOrgId: orgId } }, select: { id: true } });
  const found = await existing();
  if (found) return { ok: true, channelId: found.id };
  try {
    return await withAudit(async (tx) => {
      const channel = await tx.channel.create({ data: { offerId, counterpartyOrgId: orgId }, select: { id: true } });
      return {
        result: { ok: true as const, channelId: channel.id },
        audit: { actorId: userId!, action: "offer.interest", entityType: "Channel", entityId: channel.id, environment, ...allowed.acting },
      };
    });
  } catch (e) {
    // A concurrent click created it first.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") return { ok: true, channelId: (await existing())!.id };
    throw e;
  }
}

// ---------- paid listing ad "Zvýraznit" (D01) ----------

async function listingAdPrice(environment: AppEnvironment) {
  try {
    return (await getConfig("d6", environment)).listingAd;
  } catch (e) {
    if (e instanceof ConfigMissing || e instanceof ConfigNotApproved) return null;
    throw e;
  }
}

// The firm's own published SELL offer, or null.
const ownSellOffer = (offerId: string) =>
  db.offer.findFirst({ where: { id: offerId, type: "SELL", ...PUBLISHED() }, select: { id: true, case: { select: { ownerOrgId: true } } } });

// The price shown before the "Zvýraznit" button (price: null = the ad cannot be ordered now).
export async function quoteListingAd(
  userId: string | null,
  offerId: string,
  environment: AppEnvironment,
): Promise<Refused | { ok: false; code: "NOT_FOUND" } | { ok: true; highlighted: boolean; price: { price: string; currency: string; vatPct: string } | null }> {
  const offer = await ownSellOffer(offerId);
  if (!offer) return userId ? NOT_FOUND : { ok: false, code: "UNAUTHENTICATED" };
  const allowed = await guard(userId, "order.place", { kind: "org", orgId: offer.case.ownerOrgId });
  if (!allowed.ok) return allowed;
  if (!(await moduleEnabled("sell", environment))) return DISABLED;
  return { ok: true, highlighted: (await highlightedIds([offerId])).has(offerId), price: await listingAdPrice(environment) };
}

// The acting person confirms the shown price: one Order(LISTING_AD) + one FeeCharge(LISTING_AD) in one
// transaction under the Offer lock. One ad per offer: a repeat (same key, a new key, or a parallel
// click) charges nothing more and returns the existing order. Publishing itself is free.
export async function orderListingAd(
  userId: string | null,
  offerId: string,
  idempotencyKey: string,
  environment: AppEnvironment,
): Promise<
  Refused | NotReady | { ok: false; code: "NOT_FOUND" | "AD_NOT_AVAILABLE" } | { ok: true; orderId: string; replay?: true }
> {
  const offer = await ownSellOffer(offerId);
  if (!offer) return userId ? NOT_FOUND : { ok: false, code: "UNAUTHENTICATED" };
  const orgId = offer.case.ownerOrgId;
  const allowed = await guardAudited(userId, "order.place", { kind: "org", orgId }, environment);
  if (!allowed.ok) return allowed;
  if (!(await moduleEnabled("sell", environment))) return DISABLED;
  const notReady = await productionGate(db, "sell", environment);
  if (notReady) return notReady;
  const price = await listingAdPrice(environment);
  if (!price) return { ok: false, code: "AD_NOT_AVAILABLE" };

  try {
    return await db.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ status: string }[]>`SELECT status FROM "Offer" WHERE id = ${offerId} FOR UPDATE`;
      const seen = await tx.order.findUnique({ where: { idempotencyKey }, select: { id: true, orgId: true, kind: true, ref: true } });
      if (seen) return seen.orgId === orgId && seen.kind === "LISTING_AD" && seen.ref === offerId ? { ok: true as const, orderId: seen.id, replay: true as const } : NOT_FOUND;
      const existing = await tx.order.findFirst({ where: { kind: "LISTING_AD", ref: offerId }, select: { id: true } });
      if (existing) return { ok: true as const, orderId: existing.id, replay: true as const };
      if (locked?.status !== "PUBLISHED") return NOT_FOUND;

      const order = await tx.order.create({
        data: { orgId, kind: "LISTING_AD", ref: offerId, priceSnapshot: price, confirmedById: allowed.actor.userId, confirmedAt: new Date(), idempotencyKey },
        select: { id: true },
      });
      const charge = await tx.feeCharge.create({
        data: { kind: "LISTING_AD", orderId: order.id, payerOrgId: orgId, amount: price.price, currency: price.currency, vatPct: price.vatPct },
        select: { id: true },
      });
      await auditTx(tx, {
        actorId: allowed.actor.userId,
        action: "listingAd.ordered",
        entityType: "Order",
        entityId: order.id,
        environment,
        ...allowed.acting,
        metadata: { offerId, feeChargeId: charge.id },
      });
      return { ok: true as const, orderId: order.id };
    });
  } catch (e) {
    // The same key won a parallel race (P2002 on Order.idempotencyKey): report its order.
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const seen = await db.order.findUnique({ where: { idempotencyKey }, select: { id: true, ref: true } });
      if (seen?.ref === offerId) return { ok: true, orderId: seen.id, replay: true };
    }
    throw e;
  }
}

// ---------- Kupuji "hledám" profiles (D02) ----------

const AMOUNT = z.string().regex(/^\d{1,12}(\.\d{1,2})?$/);
const WantedInput = z
  .strictObject({ minAmount: AMOUNT.optional(), maxAmount: AMOUNT.optional(), claimTypes: z.array(z.enum(DebtorKind)).default([]) })
  .refine((w) => w.minAmount === undefined || w.maxAmount === undefined || Number(w.minAmount) <= Number(w.maxAmount));

export async function saveWantedProfile(
  userId: string | null,
  orgId: string,
  input: unknown,
  environment: AppEnvironment,
): Promise<GuardFailure | { ok: false; code: "INVALID" } | { ok: true; id: string }> {
  const allowed = await guard(userId, "wanted.save", { kind: "org", orgId });
  if (!allowed.ok) return allowed;
  const parsed = WantedInput.safeParse(input);
  if (!parsed.success) return { ok: false, code: "INVALID" };
  const { minAmount, maxAmount, claimTypes } = parsed.data;
  return withAudit(async (tx) => {
    const row = await tx.wantedProfile.create({ data: { orgId, minAmount, maxAmount, claimTypes: [...new Set(claimTypes)], createdById: userId! }, select: { id: true } });
    return { result: { ok: true as const, id: row.id }, audit: { actorId: userId!, action: "wanted.save", entityType: "WantedProfile", entityId: row.id, environment, ...allowed.acting } };
  });
}

export async function closeWantedProfile(userId: string | null, orgId: string, id: string, environment: AppEnvironment): Promise<GuardFailure | { ok: true }> {
  const allowed = await guard(userId, "wanted.save", { kind: "org", orgId });
  if (!allowed.ok) return allowed;
  const row = await db.wantedProfile.findFirst({ where: { id, orgId }, select: { status: true } });
  if (!row) return NOT_FOUND;
  if (row.status === "CLOSED") return { ok: true };
  return withAudit(async (tx) => {
    await tx.wantedProfile.update({ where: { id }, data: { status: "CLOSED", closedAt: new Date() } });
    return { result: { ok: true as const }, audit: { actorId: userId!, action: "wanted.close", entityType: "WantedProfile", entityId: id, environment, ...allowed.acting } };
  });
}

export async function listWantedProfiles(userId: string | null, orgId: string) {
  const allowed = await guard(userId, "offer.view", { kind: "org", orgId });
  if (!allowed.ok) return allowed;
  const rows = await db.wantedProfile.findMany({
    where: { orgId, status: "ACTIVE" },
    select: { id: true, minAmount: true, maxAmount: true, claimTypes: true },
    orderBy: { createdAt: "asc" },
  });
  return {
    ok: true as const,
    profiles: rows.map((r) => ({ ...r, minAmount: r.minAmount?.toFixed(2) ?? null, maxAmount: r.maxAmount?.toFixed(2) ?? null })),
  };
}

// A SELL offer was just published: the owners of every other firm with a matching active profile get
// a content-free notice (only the link, spec §7). notify() is loaded here, not at the top: its
// providers build the storage client from env at import, which the offer tests do not configure.
async function notifyWanted(offerId: string, summary: OfferSummary, ownerOrgId: string) {
  const profiles = await db.wantedProfile.findMany({ where: { status: "ACTIVE", orgId: { not: ownerOrgId } }, select: { orgId: true, minAmount: true, maxAmount: true, claimTypes: true } });
  const orgIds = new Set(
    profiles
      .filter((p) => (p.claimTypes.length === 0 || p.claimTypes.includes(summary.claimType)) && matchesFilter(summary, { minAmount: p.minAmount?.toString(), maxAmount: p.maxAmount?.toString() }))
      .map((p) => p.orgId),
  );
  if (orgIds.size === 0) return;
  const { notify } = await import("@/lib/services/notify");
  const owners = await db.membership.findMany({ where: { organizationId: { in: [...orgIds] }, role: "OWNER", user: { deletedAt: null } }, select: { userId: true } });
  for (const m of owners) await notify(m.userId, "wanted.match", { link: `/panel/prodat/kupuji/${offerId}` });
}

// Kupuji (D02): a buyer firm's binding purchase offer on a published SELL offer = a deal in its channel
// whose DealVersion carries the price (input as for proposeTerms: { price, currency? }). Needs the
// buyer's verified identity + representation (T02); it opens the channel like "Mám zájem" and creates
// nothing chargeable: the fee arises only on agreement. A new price on the same deal makes version n+1.
export async function placeBindingOffer(
  userId: string | null,
  orgId: string,
  offerId: string,
  input: unknown,
  environment: AppEnvironment,
): Promise<
  | Refused
  | { ok: false; code: "NOT_FOUND" | "OWN_OFFER" }
  | Exclude<Awaited<ReturnType<typeof proposeTerms>>, { ok: true }>
  | { ok: true; dealId: string; versionId: string; n: number }
> {
  const allowed = await guardAudited(userId, "offer.placeBinding", { kind: "org", orgId }, environment);
  if (!allowed.ok) return allowed;
  const offer = await db.offer.findFirst({ where: { id: offerId, type: "SELL", ...PUBLISHED() }, select: { id: true } });
  if (!offer) return NOT_FOUND;
  const channel = await expressInterest(userId, orgId, offerId, environment);
  if (!channel.ok) return channel;
  return proposeTerms(userId, orgId, channel.channelId, input, environment);
}
