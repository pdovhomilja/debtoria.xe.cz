import { Prisma, type AppEnvironment, type DealType } from "@prisma/client";
import { db } from "@/lib/db";
import { withAudit } from "@/lib/audit";
import { moduleEnabled, type PanelModule } from "@/lib/config";
import { assertOfferTransition } from "@/lib/domain/offer-machine";
import { buildOfferSummary, projectOffer, type OfferView } from "@/lib/domain/offer-projection";
import { guard, guardAudited, type GuardFailure } from "@/lib/services/guard";

type Refused = GuardFailure | { ok: false; code: "FEATURE_DISABLED" };
const DISABLED = { ok: false, code: "FEATURE_DISABLED" } as const;
const NOT_FOUND = { ok: false, code: "NOT_FOUND" } as const;

const MODULE: Record<DealType, PanelModule> = { COLLECT: "collect", SELL: "sell" };

// Publishes the case's U0 offer of this type (DRAFT → PUBLISHED), or returns the one already
// published. SELL needs a verified acting person; COLLECT only the owner role here, its D4 entry
// rule arrives with C01. The summary is built by whitelist (lib/domain/offer-projection.ts).
export async function publishOffer(
  userId: string | null,
  caseId: string,
  type: DealType,
  environment: AppEnvironment,
): Promise<Refused | { ok: true; offerId: string }> {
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
      amount: true,
      currency: true,
      dueDate: true,
      debtorKind: true,
      disputeState: true,
      debtor: { select: { address: true } },
      _count: { select: { evidence: true, versions: true } },
    },
  });
  const now = new Date();
  const { summary, evidenceLevel } = buildOfferSummary(
    {
      amount: kase.amount.toString(),
      currency: kase.currency,
      dueDate: kase.dueDate,
      debtorKind: kase.debtorKind,
      debtorAddress: kase.debtor.address,
      disputeState: kase.disputeState,
      evidenceCount: kase._count.evidence + kase._count.versions,
    },
    now,
  );
  const data = { summary, evidenceLevel, status: "PUBLISHED" as const, publishedById: userId!, publishedAt: now };

  try {
    return await withAudit(async (tx) => {
      const offer = open
        ? await tx.offer.update({ where: { id: open.id, status: "DRAFT" }, data, select: { id: true } })
        : await tx.offer.create({ data: { caseId, type, ...data }, select: { id: true } });
      return {
        result: { ok: true as const, offerId: offer.id },
        audit: { actorId: userId!, action: `offer.publish${type === "SELL" ? "Sell" : "Collect"}`, entityType: "Offer", entityId: offer.id, environment, ...allowed.acting },
      };
    });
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

// U0 listing for a marketplace participant acting for orgId: whitelisted summaries only.
export async function listOffers(
  userId: string | null,
  orgId: string,
  type: DealType,
  environment: AppEnvironment,
): Promise<Refused | { ok: true; offers: OfferView[] }> {
  const allowed = await guard(userId, "offer.view", { kind: "org", orgId });
  if (!allowed.ok) return allowed;
  if (!(await moduleEnabled(MODULE[type], environment))) return DISABLED;
  const rows = await db.offer.findMany({ where: PUBLISHED(type), select: VIEW_SELECT(orgId), orderBy: { publishedAt: "desc" } });
  const now = new Date();
  return { ok: true, offers: rows.map((r) => projectOffer(r, { viewerOrgId: orgId, interested: r.channels.length > 0 }, now)) };
}

// One published offer's U0 view. A draft, closed or unknown offer is NOT_FOUND.
export async function readOffer(
  userId: string | null,
  orgId: string,
  offerId: string,
  environment: AppEnvironment,
): Promise<Refused | { ok: false; code: "NOT_FOUND" } | { ok: true; offer: OfferView }> {
  const allowed = await guard(userId, "offer.view", { kind: "org", orgId });
  if (!allowed.ok) return allowed;
  const row = await db.offer.findFirst({ where: { id: offerId, ...PUBLISHED() }, select: VIEW_SELECT(orgId) });
  if (!row) return NOT_FOUND;
  if (!(await moduleEnabled(MODULE[row.type], environment))) return DISABLED;
  return { ok: true, offer: projectOffer(row, { viewerOrgId: orgId, interested: row.channels.length > 0 }, new Date()) };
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
  if (!offer) return NOT_FOUND;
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

// Stub (A05): a buyer's binding offer, acting for its own firm. Real deals arrive with A15/A16.
export async function placeBindingOffer(
  userId: string | null,
  orgId: string,
  environment: AppEnvironment,
): Promise<GuardFailure | { ok: false; code: "NOT_IMPLEMENTED" }> {
  const allowed = await guardAudited(userId, "offer.placeBinding", { kind: "org", orgId }, environment);
  if (!allowed.ok) return allowed;
  // Until A15 writes the real row: record the allowed decision with who acted and for whom.
  await withAudit(async () => ({
    result: undefined,
    audit: { actorId: userId!, action: "offer.placeBinding.allowed", entityType: "Organization", entityId: orgId, environment, ...allowed.acting },
  }));
  return { ok: false, code: "NOT_IMPLEMENTED" };
}
