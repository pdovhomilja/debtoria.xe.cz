import { Prisma, type AppEnvironment, type DealStatus, type DealType, type HandoverStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx } from "@/lib/audit";
import { ConfigMissing, ConfigNotApproved, getConfig, type ConfigKey, type ConfigValue } from "@/lib/config";
import { assertDealTransition } from "@/lib/domain/deal-machine";
import { agencyAdmitted, entryVerdict } from "@/lib/domain/agency-entry";
import type { DealTerms } from "@/lib/domain/deal-terms";
import { fakeBillingProvider } from "@/lib/providers/fakes/billing";
import type { BillingProvider } from "@/lib/providers/types";
import { generateDocument } from "@/lib/services/documents";
import { guard, guardAudited, type Acting, type GuardFailure } from "@/lib/services/guard";
import { entryRule } from "@/lib/services/offers";
import { completeCeremony, startSigning } from "@/lib/services/signing";

// Handover U3 (spec §6, A18). After AGREED each deal gets one Handover row with the ordered steps of
// its type. Every step is idempotent and keyed by the deal: the package snapshot and the purchase
// price record are created once per deal, the fee invoice uses FeeCharge.id as the provider's
// idempotency key. A step that fails sets BLOCKED + lastError and stops; running again starts at the
// first step not done, under the same IDs. A step that waits for a person (a confirmation, an upload)
// leaves the handover PENDING. Rights activate only in the transaction that marks the last step done.

export type StepKey = "PACKAGE" | "CONTRACT" | "FEE_INVOICE" | "PURCHASE_PRICE" | "COMPLETION";
export type Step = {
  key: StepKey;
  status: "PENDING" | "WAITING" | "DONE" | "FAILED";
  at?: string;
  ref?: Record<string, string>; // IDs the step produced (invoice refs by FeeCharge.id, package, record)
  error?: string;
  waitingFor?: string;
};

const STEPS: Record<DealType, StepKey[]> = {
  COLLECT: ["PACKAGE", "CONTRACT", "FEE_INVOICE"],
  SELL: ["PACKAGE", "CONTRACT", "FEE_INVOICE", "PURCHASE_PRICE", "COMPLETION"],
};

type Outcome = { done: Record<string, string> } | { waiting: string } | { failed: string };
type Ctx = { dealId: string; agreedVersionId: string; type: DealType; offerId: string; counterpartyOrgId: string; terms: DealTerms; environment: AppEnvironment; billing: BillingProvider };
type Tx = Prisma.TransactionClient;
type Deal = { id: string; status: DealStatus; counterpartyOrgId: string; agreedVersionId: string | null; offerId: string; offer: { type: DealType; caseId: string } };

export type HandoverResult = { ok: true; status: HandoverStatus; lastError: string | null; steps: Step[] };

const NOT_FOUND = { ok: false, code: "NOT_FOUND" } as const;
const NOT_AGREED = { ok: false, code: "NOT_AGREED" } as const;
const DEAL_CLOSED = { ok: false, code: "DEAL_CLOSED" } as const;
const HANDOVER_DEAL: DealStatus[] = ["AGREED", "HANDING_OVER", "HANDED_OVER"];

class StepFailed extends Error {}

async function config<K extends ConfigKey>(key: K, environment: AppEnvironment): Promise<ConfigValue<K>> {
  try {
    return await getConfig(key, environment);
  } catch (e) {
    if (e instanceof ConfigMissing || e instanceof ConfigNotApproved) throw new StepFailed(`CONFIG_NOT_APPROVED ${key}`);
    throw e;
  }
}

async function purchasePriceRecord(ctx: Ctx) {
  if (!ctx.terms.price) throw new StepFailed("NO_PRICE");
  await db.purchasePriceRecord.createMany({ data: { dealId: ctx.dealId, amount: ctx.terms.price.amount, currency: ctx.terms.price.currency }, skipDuplicates: true });
  return db.purchasePriceRecord.findUniqueOrThrow({ where: { dealId: ctx.dealId }, include: { evidenceDocVersion: { select: { reviewedAt: true } } } });
}

// COLLECT (C01, T05): the D4 entry rule is checked again at handover (current stage, or the
// instruction recorded at publishing), and the agency must still be approved by support. Returns what
// let the agency in (C03: the step's ref, so the audit shows whether it was the client's instruction).
async function agencyEntry(ctx: Ctx): Promise<"STAGE" | "CLIENT_INSTRUCTION" | null> {
  const [rule, offer, agency] = await Promise.all([
    entryRule(ctx.environment),
    db.offer.findUniqueOrThrow({ where: { id: ctx.offerId }, select: { clientInstructionAt: true, case: { select: { manageStage: true } } } }),
    db.agency.findUnique({ where: { organizationId: ctx.counterpartyOrgId }, select: { status: true } }),
  ]);
  if (!rule || !agencyAdmitted(agency?.status)) return null;
  const byStage = entryVerdict(rule, { manageStage: offer.case.manageStage, clientInstruction: false }, "HANDOVER").ok;
  if (byStage) return "STAGE";
  const byInstruction = entryVerdict(rule, { manageStage: offer.case.manageStage, clientInstruction: offer.clientInstructionAt !== null }, "HANDOVER").ok;
  return byInstruction ? "CLIENT_INSTRUCTION" : null;
}

// COLLECT (C03): the mandate contract, generated from the agreed version once per deal and signed
// through the sandbox QES ceremony by the two people who approved that version (their approvals stand
// for the signing clicks); the platform signs last. A retry reuses the document and the request.
async function signedMandate(ctx: Ctx): Promise<Record<string, string>> {
  const { terms } = ctx;
  const [version, kase] = await Promise.all([
    db.dealVersion.findUniqueOrThrow({ where: { id: ctx.agreedVersionId }, select: { n: true, termsHash: true, approvals: { select: { side: true, userId: true } } } }),
    db.case.findUniqueOrThrow({ where: { id: terms.case.id }, select: { jurisdiction: true } }),
  ]);
  const existing = await db.generatedDocument.findFirst({
    where: { caseId: terms.case.id, type: "AGENCY_MANDATE", inputs: { path: ["dealVersionId"], equals: ctx.agreedVersionId } },
    select: { id: true },
  });
  const c = terms.collection;
  const doc =
    existing ??
    (await generateDocument({
      caseId: terms.case.id,
      type: "AGENCY_MANDATE",
      language: "CS",
      countryCode: kase.jurisdiction,
      inputs: {
        dealVersionId: ctx.agreedVersionId,
        n: version.n,
        termsHash: version.termsHash,
        owner: terms.parties.owner.legalName,
        agency: terms.parties.counterparty.legalName,
        case: { reference: terms.case.reference, balance: terms.case.balance, currency: terms.case.currency },
        commissionPct: c?.commissionPct ?? "",
        fixedCosts: c?.fixedCosts ?? null,
        scope: c?.scope ?? null,
        durationDays: c?.durationDays ?? null,
        packageSize: terms.packageDocVersionIds.length,
      },
    }));
  const signer = { creditor: version.approvals.find((a) => a.side === "OWNER")!.userId, agency: version.approvals.find((a) => a.side === "COUNTERPARTY")!.userId };
  const request =
    (await db.signatureRequest.findFirst({ where: { documentId: doc.id }, select: { id: true } })) ??
    (await startSigning(doc.id, [
      { role: "creditor", userId: signer.creditor, name: terms.parties.owner.legalName },
      { role: "agency", userId: signer.agency, name: terms.parties.counterparty.legalName },
      { role: "platform", name: "Debtoria (platforma)" },
    ]));
  const pending = await db.signature.findMany({ where: { requestId: request.id, status: "PENDING", signerRole: { in: ["creditor", "agency"] } }, select: { signerRole: true } });
  for (const { signerRole } of pending) await completeCeremony(request.id, signerRole, signer[signerRole as keyof typeof signer]);
  // The ceremony stores the signed artifact last; a request left unsigned by a failure there is never "done".
  const { status } = await db.signatureRequest.findUniqueOrThrow({ where: { id: request.id }, select: { status: true } });
  if (status !== "SIGNED") throw new StepFailed("MANDATE_NOT_SIGNED");
  return { generatedDocumentId: doc.id, signatureRequestId: request.id };
}

const HANDLERS: Record<StepKey, (ctx: Ctx) => Promise<Outcome>> = {
  // The documents listed in the agreed version, snapshotted once. D3 NEVER → no handover ("při nejasnosti nepředat").
  async PACKAGE(ctx) {
    const entry = ctx.type === "COLLECT" ? await agencyEntry(ctx) : null;
    if (ctx.type === "COLLECT" && !entry) return { failed: "ENTRY_RULE" };
    if ((await config("d3", ctx.environment)).revealPartiesAt === "NEVER") return { failed: "PARTIES_NOT_REVEALED" };
    await db.handoverPackage.createMany({ data: { dealId: ctx.dealId, docVersionIds: ctx.terms.packageDocVersionIds, fields: [] }, skipDuplicates: true });
    const pkg = await db.handoverPackage.findUniqueOrThrow({ where: { dealId: ctx.dealId }, select: { id: true } });
    return { done: { handoverPackageId: pkg.id, ...(entry && { entry }) } };
  },
  // Sandbox QES signs the contract of the agreed version: for COLLECT the mandate contract (C03); the
  // SELL assignment contract comes with its handover ticket. Without the sandbox a signed upload waits.
  async CONTRACT(ctx) {
    const d2 = await config("d2", ctx.environment);
    if (d2.contractSignature !== "SANDBOX_QES") return { waiting: "SIGNED_CONTRACT_UPLOAD" };
    const mandate = ctx.type === "COLLECT" ? await signedMandate(ctx) : {};
    return { done: { method: "SANDBOX_QES", dealVersionId: ctx.agreedVersionId, ...mandate } };
  },
  // One invoice per FeeCharge of the deal; the charge's ID is the idempotency key, so a retry after an
  // outage (or after a lost response) never issues a second invoice.
  async FEE_INVOICE(ctx) {
    const charges = await db.feeCharge.findMany({ where: { dealId: ctx.dealId }, orderBy: { id: "asc" } });
    const refs: Record<string, string> = {};
    for (const c of charges) {
      const { invoiceRef } = await ctx.billing.createInvoice({
        idempotencyKey: c.id,
        payerOrgId: c.payerOrgId,
        amount: c.amount.toFixed(2),
        currency: c.currency,
        vatPct: c.vatPct.toFixed(2),
        description: `Debtoria ${ctx.type} ${ctx.terms.case.reference}`,
      });
      refs[c.id] = invoiceRef;
    }
    return { done: refs };
  },
  // SELL: the price is recorded (never processed) and, when D2 says so, confirmed by both sides before U3.
  async PURCHASE_PRICE(ctx) {
    const d2 = await config("d2", ctx.environment);
    const record = await purchasePriceRecord(ctx);
    if (d2.purchasePriceBeforeU3 && !(record.sellerConfirmedAt && record.buyerConfirmedAt)) return { waiting: "PURCHASE_PRICE_CONFIRMATION" };
    return { done: { purchasePriceRecordId: record.id } };
  },
  // SELL: completion evidence on the price record, reviewed by support.
  async COMPLETION(ctx) {
    const record = await purchasePriceRecord(ctx);
    if (!record.evidenceDocVersionId || !record.evidenceDocVersion?.reviewedAt) return { waiting: "COMPLETION_EVIDENCE" };
    return { done: { evidenceDocVersionId: record.evidenceDocVersionId } };
  },
};

async function runStep(key: StepKey, ctx: Ctx): Promise<Outcome> {
  try {
    return await HANDLERS[key](ctx);
  } catch (e) {
    return { failed: e instanceof Error ? e.message : String(e) };
  }
}

function result(h: { status: HandoverStatus; lastError: string | null; steps: Prisma.JsonValue }): HandoverResult {
  return { ok: true, status: h.status, lastError: h.lastError, steps: h.steps as Step[] };
}

async function lock(tx: Tx, deal: Deal) {
  // Always the case first, then the deal (the A16 order), then the handover.
  await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${deal.offer.caseId} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "Deal" WHERE id = ${deal.id} FOR UPDATE`;
  await tx.$queryRaw`SELECT id FROM "Handover" WHERE "dealId" = ${deal.id} FOR UPDATE`;
}

// The Handover row of an agreed deal, created once; the deal goes AGREED → HANDING_OVER with it.
async function start(deal: Deal, userId: string, acting: Acting, environment: AppEnvironment) {
  return db.$transaction(async (tx) => {
    await lock(tx, deal);
    const existing = await tx.handover.findUnique({ where: { dealId: deal.id } });
    if (existing) return existing;
    const { status } = await tx.deal.findUniqueOrThrow({ where: { id: deal.id }, select: { status: true } });
    if (status !== "AGREED") return null;
    assertDealTransition(status, "HANDING_OVER");
    await tx.deal.update({ where: { id: deal.id }, data: { status: "HANDING_OVER" } });
    const steps: Step[] = STEPS[deal.offer.type].map((key) => ({ key, status: "PENDING" }));
    const h = await tx.handover.create({ data: { dealId: deal.id, steps } });
    await auditTx(tx, { actorId: userId, action: "handover.start", entityType: "Handover", entityId: h.id, dealVersionId: deal.agreedVersionId!, environment, ...acting });
    return h;
  });
}

// U3 rights, in the transaction of the last step (spec §6).
async function activateRights(tx: Tx, deal: Deal) {
  const caseId = deal.offer.caseId;
  if (deal.offer.type === "COLLECT") {
    await tx.caseRight.create({ data: { caseId, orgId: deal.counterpartyOrgId, kind: "AGENCY_MANDATE", sourceDealId: deal.id } });
    await tx.case.update({ where: { id: caseId }, data: { collectionStatus: "AWARDED" } });
    return;
  }
  const { ownerOrgId } = await tx.case.findUniqueOrThrow({ where: { id: caseId }, select: { ownerOrgId: true } });
  await tx.caseRight.updateMany({ where: { caseId, kind: "OWNER", revokedAt: null }, data: { revokedAt: new Date() } });
  await tx.caseRight.createMany({
    data: [
      { caseId, orgId: deal.counterpartyOrgId, kind: "OWNER", sourceDealId: deal.id },
      { caseId, orgId: ownerOrgId, kind: "ARCHIVE_READONLY", sourceDealId: deal.id },
    ],
  });
  await tx.case.update({ where: { id: caseId }, data: { ownerOrgId: deal.counterpartyOrgId, origin: "PURCHASED", activeDealId: null } });
}

// Records one step's outcome. The step that completes the list also activates the rights, here.
async function commit(deal: Deal, key: StepKey, outcome: Outcome, userId: string, acting: Acting, environment: AppEnvironment) {
  return db.$transaction(async (tx) => {
    await lock(tx, deal);
    const h = await tx.handover.findUniqueOrThrow({ where: { dealId: deal.id } });
    const { status } = await tx.deal.findUniqueOrThrow({ where: { id: deal.id }, select: { status: true } });
    if (h.status === "DONE" || status !== "HANDING_OVER") return h; // done by a parallel run, or cancelled meanwhile
    const at = new Date().toISOString();
    const steps = (h.steps as Step[]).map((s): Step => {
      if (s.key !== key || s.status === "DONE") return s;
      if ("done" in outcome) return { key, status: "DONE", at, ref: outcome.done };
      if ("waiting" in outcome) return { key, status: "WAITING", at, waitingFor: outcome.waiting };
      return { key, status: "FAILED", at, error: outcome.failed };
    });
    const audit = { actorId: userId, entityType: "Handover", entityId: h.id, dealVersionId: deal.agreedVersionId!, environment, ...acting };

    if ("failed" in outcome) {
      const lastError = `${key}: ${outcome.failed}`;
      await auditTx(tx, { ...audit, action: "handover.blocked", metadata: { step: key }, reason: lastError });
      return tx.handover.update({ where: { id: h.id }, data: { steps, status: "BLOCKED", lastError } });
    }
    if ("done" in outcome) await auditTx(tx, { ...audit, action: "handover.step", metadata: { step: key, ref: outcome.done } });
    if (steps.every((s) => s.status === "DONE")) {
      await activateRights(tx, deal);
      assertDealTransition(status, "HANDED_OVER");
      await tx.deal.update({ where: { id: deal.id }, data: { status: "HANDED_OVER" } });
      await auditTx(tx, { ...audit, action: "handover.done" });
      return tx.handover.update({ where: { id: h.id }, data: { steps, status: "DONE", lastError: null } });
    }
    return tx.handover.update({ where: { id: h.id }, data: { steps, status: "PENDING", lastError: null } });
  });
}

async function channelOf(deal: { offerId: string; counterpartyOrgId: string }) {
  const ch = await db.channel.findUniqueOrThrow({ where: { offerId_counterpartyOrgId: { offerId: deal.offerId, counterpartyOrgId: deal.counterpartyOrgId } }, select: { id: true } });
  return ch.id;
}

async function loadDeal(dealId: string): Promise<Deal | null> {
  return db.deal.findFirst({
    where: { id: dealId, offer: { case: { deletedAt: null } } },
    select: { id: true, status: true, counterpartyOrgId: true, agreedVersionId: true, offerId: true, offer: { select: { type: true, caseId: true } } },
  });
}

// Starts or continues ("Zopakovat") the handover of an agreed deal: an owner of either side. Runs the
// steps from the first one not done until one fails (BLOCKED), waits for a person (PENDING) or the
// last one is done (DONE, rights active).
export async function runHandover(
  userId: string | null,
  orgId: string,
  dealId: string,
  environment: AppEnvironment,
  billing: BillingProvider = fakeBillingProvider,
): Promise<GuardFailure | typeof NOT_FOUND | typeof NOT_AGREED | typeof DEAL_CLOSED | HandoverResult> {
  if (!userId) return { ok: false, code: "UNAUTHENTICATED" };
  const deal = await loadDeal(dealId);
  if (!deal) return NOT_FOUND;
  const allowed = await guardAudited(userId, "deal.propose", { kind: "channel", channelId: await channelOf(deal), orgId }, environment);
  if (!allowed.ok) return allowed;
  if (!HANDOVER_DEAL.includes(deal.status)) return deal.agreedVersionId ? DEAL_CLOSED : NOT_AGREED;

  let h = await start(deal, userId, allowed.acting, environment);
  if (!h) return DEAL_CLOSED;
  const { terms } = await db.dealVersion.findUniqueOrThrow({ where: { id: deal.agreedVersionId! }, select: { terms: true } });
  const ctx: Ctx = {
    dealId: deal.id,
    agreedVersionId: deal.agreedVersionId!,
    type: deal.offer.type,
    offerId: deal.offerId,
    counterpartyOrgId: deal.counterpartyOrgId,
    terms: terms as DealTerms,
    environment,
    billing,
  };
  for (const step of h.steps as Step[]) {
    if (h.status === "DONE") break;
    if (step.status === "DONE") continue;
    const outcome = await runStep(step.key, ctx);
    h = await commit(deal, step.key, outcome, userId, allowed.acting, environment);
    if (!("done" in outcome)) break;
  }
  return result(h);
}

// The handover card of the deal screen: status, steps and the last error; null before AGREED.
export async function readHandover(userId: string | null, orgId: string, dealId: string): Promise<GuardFailure | typeof NOT_FOUND | { ok: true; handover: HandoverResult | null }> {
  if (!userId) return { ok: false, code: "UNAUTHENTICATED" };
  const deal = await loadDeal(dealId);
  if (!deal) return NOT_FOUND;
  const allowed = await guard(userId, "deal.read", { kind: "channel", channelId: await channelOf(deal), orgId });
  if (!allowed.ok) return allowed;
  const h = await db.handover.findUnique({ where: { dealId } });
  return { ok: true, handover: h && result(h) };
}
