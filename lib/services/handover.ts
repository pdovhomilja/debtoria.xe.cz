import { randomUUID } from "node:crypto";
import { Prisma, type AppEnvironment, type DealStatus, type DealType, type Handover, type HandoverStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx, type AuditEntry } from "@/lib/audit";
import { ConfigMissing, ConfigNotApproved, getConfig, type ConfigKey, type ConfigValue } from "@/lib/config";
import { assertDealTransition } from "@/lib/domain/deal-machine";
import { agencyAdmitted, entryVerdict } from "@/lib/domain/agency-entry";
import type { DealTerms } from "@/lib/domain/deal-terms";
import { fakeBillingProvider } from "@/lib/providers/fakes/billing";
import type { BillingProvider } from "@/lib/providers/types";
import { generateDocument, MAX_UPLOAD_BYTES, UPLOAD_TYPES } from "@/lib/services/documents";
import { sha256hex } from "@/lib/ids";
import { storage } from "@/lib/providers/storage";
import { isSupport } from "@/lib/services/support";
import { guard, guardAudited, type Acting, type GuardFailure } from "@/lib/services/guard";
import { entryRule } from "@/lib/services/offers";
import { completeCeremony, startSigning } from "@/lib/services/signing";

// Handover U3 (spec §6, A18). After AGREED each deal gets one Handover row with the ordered steps of
// its type. Every step is idempotent and keyed by the deal: the package snapshot and the purchase
// price record are created once per deal, the fee invoice uses FeeCharge.id as the provider's
// idempotency key. A step that fails sets BLOCKED + lastError and stops; running again starts at the
// first step not done, under the same IDs. A step that waits for a person (a confirmation, an upload)
// leaves the handover PENDING. Rights activate only in the transaction that marks the last step done.

export type StepKey = "PACKAGE" | "CONTRACT" | "FEE_INVOICE" | "PURCHASE_PRICE" | "COMPLETION" | "NOTICE";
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
  SELL: ["PACKAGE", "CONTRACT", "FEE_INVOICE", "PURCHASE_PRICE", "COMPLETION", "NOTICE"],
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

// The contract of the agreed version, generated once per deal and signed through the sandbox QES
// ceremony by the two people who approved that version (their approvals stand for the signing clicks);
// the platform signs last. A retry reuses the document and the request. COLLECT: the mandate contract
// (C03); SELL: the assignment contract (D03).
async function signedContract(
  ctx: Ctx,
  type: "AGENCY_MANDATE" | "ASSIGNMENT_CONTRACT",
  roles: { owner: string; counterparty: string },
  inputs: (version: { n: number; termsHash: string }) => Record<string, unknown>,
): Promise<Record<string, string>> {
  const { terms } = ctx;
  const [version, kase] = await Promise.all([
    db.dealVersion.findUniqueOrThrow({ where: { id: ctx.agreedVersionId }, select: { n: true, termsHash: true, approvals: { select: { side: true, userId: true } } } }),
    db.case.findUniqueOrThrow({ where: { id: terms.case.id }, select: { jurisdiction: true } }),
  ]);
  const existing = await db.generatedDocument.findFirst({
    where: { caseId: terms.case.id, type, inputs: { path: ["dealVersionId"], equals: ctx.agreedVersionId } },
    select: { id: true },
  });
  const doc =
    existing ??
    (await generateDocument({ caseId: terms.case.id, type, language: "CS", countryCode: kase.jurisdiction, inputs: { dealVersionId: ctx.agreedVersionId, ...inputs(version) } }));
  const signer = {
    [roles.owner]: version.approvals.find((a) => a.side === "OWNER")!.userId,
    [roles.counterparty]: version.approvals.find((a) => a.side === "COUNTERPARTY")!.userId,
  };
  const request =
    (await db.signatureRequest.findFirst({ where: { documentId: doc.id }, select: { id: true } })) ??
    (await startSigning(doc.id, [
      { role: roles.owner, userId: signer[roles.owner], name: terms.parties.owner.legalName },
      { role: roles.counterparty, userId: signer[roles.counterparty], name: terms.parties.counterparty.legalName },
      { role: "platform", name: "Debtoria (platforma)" },
    ]));
  const pending = await db.signature.findMany({ where: { requestId: request.id, status: "PENDING", signerRole: { in: [roles.owner, roles.counterparty] } }, select: { signerRole: true } });
  for (const { signerRole } of pending) await completeCeremony(request.id, signerRole, signer[signerRole]);
  // The ceremony stores the signed artifact last; a request left unsigned by a failure there is never "done".
  const { status } = await db.signatureRequest.findUniqueOrThrow({ where: { id: request.id }, select: { status: true } });
  if (status !== "SIGNED") throw new StepFailed(type === "AGENCY_MANDATE" ? "MANDATE_NOT_SIGNED" : "ASSIGNMENT_NOT_SIGNED");
  return { generatedDocumentId: doc.id, signatureRequestId: request.id };
}

function signedMandate(ctx: Ctx) {
  const { terms } = ctx;
  const c = terms.collection;
  return signedContract(ctx, "AGENCY_MANDATE", { owner: "creditor", counterparty: "agency" }, (v) => ({
    n: v.n,
    termsHash: v.termsHash,
    owner: terms.parties.owner.legalName,
    agency: terms.parties.counterparty.legalName,
    case: { reference: terms.case.reference, balance: terms.case.balance, currency: terms.case.currency },
    commissionPct: c?.commissionPct ?? "",
    fixedCosts: c?.fixedCosts ?? null,
    scope: c?.scope ?? null,
    durationDays: c?.durationDays ?? null,
    packageSize: terms.packageDocVersionIds.length,
  }));
}

function signedAssignment(ctx: Ctx) {
  const { terms } = ctx;
  if (!terms.price) throw new StepFailed("NO_PRICE");
  const price = terms.price;
  return signedContract(ctx, "ASSIGNMENT_CONTRACT", { owner: "assignor", counterparty: "assignee" }, (v) => ({
    n: v.n,
    termsHash: v.termsHash,
    assignor: terms.parties.owner.legalName,
    assignee: terms.parties.counterparty.legalName,
    case: { reference: terms.case.reference, balance: terms.case.balance, currency: terms.case.currency },
    price: { amount: price.amount, currency: price.currency },
    packageSize: terms.packageDocVersionIds.length,
  }));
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
  // Sandbox QES signs the contract of the agreed version: the mandate contract (COLLECT, C03) or the
  // assignment contract (SELL, D03). Without the sandbox a signed upload waits.
  async CONTRACT(ctx) {
    const d2 = await config("d2", ctx.environment);
    if (d2.contractSignature !== "SANDBOX_QES") return { waiting: "SIGNED_CONTRACT_UPLOAD" };
    const contract = ctx.type === "COLLECT" ? await signedMandate(ctx) : await signedAssignment(ctx);
    return { done: { method: "SANDBOX_QES", dealVersionId: ctx.agreedVersionId, ...contract } };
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
  // SELL (D03): the debtor notice of assignment, prepared once for the new owner, who sends it. Its
  // transaction is the last one: the owner changes there.
  async NOTICE(ctx) {
    const { terms } = ctx;
    const existing = await db.generatedDocument.findFirst({
      where: { caseId: terms.case.id, type: "ASSIGNMENT_NOTICE", inputs: { path: ["dealVersionId"], equals: ctx.agreedVersionId } },
      select: { id: true, objectKey: true },
    });
    const kase = await db.case.findUniqueOrThrow({ where: { id: terms.case.id }, select: { jurisdiction: true, debtor: { select: { name: true } } } });
    const doc =
      existing ??
      (await generateDocument({
        caseId: terms.case.id,
        type: "ASSIGNMENT_NOTICE",
        language: "CS",
        countryCode: kase.jurisdiction,
        inputs: {
          dealVersionId: ctx.agreedVersionId,
          debtor: kase.debtor.name,
          assignor: terms.parties.owner.legalName,
          assignee: terms.parties.counterparty.legalName,
          case: { reference: terms.case.reference, balance: terms.case.balance, currency: terms.case.currency },
        },
      }));
    return { done: { generatedDocumentId: doc.id, objectKey: doc.objectKey } };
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

// U3 rights, in the transaction of the last step (spec §6). SELL: each right revoked or granted gets
// its own audit row with its timestamp (D05, T31).
async function activateRights(tx: Tx, deal: Deal, audit: Omit<AuditEntry, "action">) {
  const caseId = deal.offer.caseId;
  if (deal.offer.type === "COLLECT") {
    await tx.caseRight.create({ data: { caseId, orgId: deal.counterpartyOrgId, kind: "AGENCY_MANDATE", sourceDealId: deal.id } });
    await tx.case.update({ where: { id: caseId }, data: { collectionStatus: "AWARDED" } });
    return;
  }
  const { ownerOrgId } = await tx.case.findUniqueOrThrow({ where: { id: caseId }, select: { ownerOrgId: true } });
  const now = new Date();
  const log = (action: string, r: { id: string; orgId: string; kind: string }, at: Record<string, string>) =>
    auditTx(tx, { ...audit, action, entityType: "CaseRight", entityId: r.id, metadata: { caseId, orgId: r.orgId, kind: r.kind, sourceDealId: deal.id, ...at } });
  const owners = await tx.caseRight.findMany({ where: { caseId, kind: "OWNER", revokedAt: null }, select: { id: true, orgId: true, kind: true } });
  await tx.caseRight.updateMany({ where: { id: { in: owners.map((r) => r.id) } }, data: { revokedAt: now } });
  for (const r of owners) await log("caseRight.revoke", r, { revokedAt: now.toISOString() });
  for (const data of [
    { caseId, orgId: deal.counterpartyOrgId, kind: "OWNER" as const, sourceDealId: deal.id, grantedAt: now },
    { caseId, orgId: ownerOrgId, kind: "ARCHIVE_READONLY" as const, sourceDealId: deal.id, grantedAt: now },
  ]) {
    const r = await tx.caseRight.create({ data, select: { id: true, orgId: true, kind: true } });
    await log("caseRight.grant", r, { grantedAt: now.toISOString() });
  }
  // The seller's listings of the case end with the sale: nobody new can express interest and reach the buyer.
  await tx.offer.updateMany({ where: { caseId, status: { not: "CLOSED" } }, data: { status: "CLOSED", closedAt: now } });
  await tx.case.update({ where: { id: caseId }, data: { ownerOrgId: deal.counterpartyOrgId, origin: "PURCHASED", activeDealId: null } });
}

// Records one step's outcome. The step that completes the list also activates the rights, here.
async function commit(deal: Deal, key: StepKey, outcome: Outcome, userId: string, acting: Acting | undefined, environment: AppEnvironment) {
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
      await activateRights(tx, deal, audit);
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

  const h = await start(deal, userId, allowed.acting, environment);
  if (!h) return DEAL_CLOSED;
  return advance(deal, h, userId, allowed.acting, environment, billing);
}

// Runs the steps from the first one not done until one fails (BLOCKED), waits for a person (PENDING)
// or the last one is done (DONE, rights active). A support decision runs it without an acting firm.
async function advance(
  deal: Deal,
  handover: Handover,
  userId: string,
  acting: Acting | undefined,
  environment: AppEnvironment,
  billing: BillingProvider,
): Promise<HandoverResult> {
  let h = handover;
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
    h = await commit(deal, step.key, outcome, userId, acting, environment);
    if (!("done" in outcome)) break;
  }
  return result(h);
}

// SELL (D03): this side confirms the recorded purchase price (seller = the case owner's firm, buyer =
// the counterparty). Each confirmation is set once (the record's trigger); a replay keeps the first.
// Then the handover continues, so the second confirmation moves it on to the completion evidence.
export async function confirmPurchasePrice(
  userId: string | null,
  orgId: string,
  dealId: string,
  environment: AppEnvironment,
  billing: BillingProvider = fakeBillingProvider,
): Promise<Awaited<ReturnType<typeof runHandover>> | { ok: false; code: "NOT_READY" }> {
  if (!userId) return { ok: false, code: "UNAUTHENTICATED" };
  const deal = await loadDeal(dealId);
  if (!deal) return NOT_FOUND;
  const allowed = await guardAudited(userId, "deal.approve", { kind: "channel", channelId: await channelOf(deal), orgId }, environment);
  if (!allowed.ok) return allowed;
  const record = await db.purchasePriceRecord.findUnique({ where: { dealId }, select: { id: true } });
  if (deal.offer.type !== "SELL" || deal.status !== "HANDING_OVER" || !record) return { ok: false, code: "NOT_READY" };
  const field = orgId === deal.counterpartyOrgId ? "buyerConfirmedAt" : "sellerConfirmedAt";
  await db.$transaction(async (tx) => {
    const { count } = await tx.purchasePriceRecord.updateMany({ where: { id: record.id, [field]: null }, data: { [field]: new Date() } });
    if (count === 1) {
      await auditTx(tx, { actorId: userId, action: "handover.price.confirm", entityType: "PurchasePriceRecord", entityId: record.id, dealVersionId: deal.agreedVersionId!, environment, metadata: { side: field === "buyerConfirmedAt" ? "BUYER" : "SELLER" }, ...allowed.acting });
    }
  });
  return runHandover(userId, orgId, dealId, environment, billing);
}

// SELL (D03): either side's owner uploads the completion evidence (e.g. the bank statement of the
// paid price). It is an OWNER_ONLY version of the case tagged with the deal; it counts only once
// support verifies it (verifyCompletion), so an upload alone never moves the owner.
const EVIDENCE = "completion-evidence";

export async function uploadCompletionEvidence(
  userId: string | null,
  orgId: string,
  dealId: string,
  file: { type: string; bytes: Buffer },
  environment: AppEnvironment,
): Promise<GuardFailure | typeof NOT_FOUND | { ok: false; code: "NOT_READY" | "BAD_FILE" } | { ok: true; id: string }> {
  if (!userId) return { ok: false, code: "UNAUTHENTICATED" };
  const deal = await loadDeal(dealId);
  if (!deal) return NOT_FOUND;
  const allowed = await guardAudited(userId, "deal.propose", { kind: "channel", channelId: await channelOf(deal), orgId }, environment);
  if (!allowed.ok) return allowed;
  const record = await db.purchasePriceRecord.findUnique({ where: { dealId }, select: { evidenceDocVersionId: true } });
  if (deal.offer.type !== "SELL" || deal.status !== "HANDING_OVER" || !record || record.evidenceDocVersionId) return { ok: false, code: "NOT_READY" };
  const ext = UPLOAD_TYPES[file.type];
  if (!ext || file.bytes.length === 0 || file.bytes.length > MAX_UPLOAD_BYTES) return { ok: false, code: "BAD_FILE" };

  const caseId = deal.offer.caseId;
  const objectKey = `case/${caseId}/versions/${randomUUID()}.${ext}`;
  await storage.put(objectKey, file.bytes, file.type);
  return db.$transaction(async (tx) => {
    const last = await tx.documentVersion.findFirst({ where: { caseId, docType: EVIDENCE }, orderBy: { version: "desc" }, select: { version: true } });
    const role = await tx.membership.findFirstOrThrow({ where: { userId, organizationId: orgId }, select: { role: true } });
    const row = await tx.documentVersion.create({
      data: {
        caseId,
        docType: EVIDENCE,
        version: (last?.version ?? 0) + 1,
        authorUserId: userId,
        authorRole: role.role,
        purpose: "COMPLETION_EVIDENCE",
        visibility: "OWNER_ONLY",
        origin: "UPLOADED",
        inputsSnapshot: { dealId },
        objectKey,
        sha256: sha256hex(file.bytes),
      },
      select: { id: true },
    });
    await auditTx(tx, { actorId: userId, action: "handover.completion.upload", entityType: "DocumentVersion", entityId: row.id, dealVersionId: deal.agreedVersionId!, environment, ...allowed.acting });
    return { ok: true as const, id: row.id };
  });
}

// Support's queue on /admin/dokonceni: SELL handovers whose completion is not verified yet, with the
// recorded price, both confirmations and the uploaded evidence.
export async function completionQueue() {
  const deals = await db.deal.findMany({
    where: { status: "HANDING_OVER", offer: { type: "SELL" } },
    orderBy: { agreedAt: "asc" },
    select: { id: true, counterpartyOrgId: true, offer: { select: { case: { select: { id: true, reference: true, ownerOrg: { select: { legalName: true } } } } } } },
  });
  const rows = await Promise.all(
    deals.map(async (d) => {
      const [record, buyer, evidence] = await Promise.all([
        db.purchasePriceRecord.findUnique({ where: { dealId: d.id } }),
        db.organization.findUniqueOrThrow({ where: { id: d.counterpartyOrgId }, select: { legalName: true } }),
        db.documentVersion.findMany({
          where: { caseId: d.offer.case.id, docType: EVIDENCE, inputsSnapshot: { path: ["dealId"], equals: d.id } },
          orderBy: { createdAt: "asc" },
          select: { id: true, createdAt: true },
        }),
      ]);
      if (!record || record.evidenceDocVersionId) return null;
      return {
        dealId: d.id,
        caseReference: d.offer.case.reference,
        seller: d.offer.case.ownerOrg.legalName,
        buyer: buyer.legalName,
        price: { amount: record.amount.toFixed(2), currency: record.currency },
        sellerConfirmedAt: record.sellerConfirmedAt,
        buyerConfirmedAt: record.buyerConfirmedAt,
        evidence,
      };
    }),
  );
  return rows.filter((r) => r !== null);
}

// The evidence file, for support's check only (the /admin/dokonceni route).
export async function completionEvidence(versionId: string) {
  return db.documentVersion.findFirst({ where: { id: versionId, docType: EVIDENCE }, select: { objectKey: true } });
}

// Support verifies one uploaded evidence of the deal (Config.d2.completionVerifiedBy SUPPORT): the
// record points at it, the version carries who reviewed it, and the handover continues to the last
// step, where the owner changes. A replay of the same verification only continues the handover.
export async function verifyCompletion(
  userId: string,
  dealId: string,
  versionId: string,
  environment: AppEnvironment,
  billing: BillingProvider = fakeBillingProvider,
): Promise<{ ok: false; code: "FORBIDDEN" | "NOT_READY" } | typeof NOT_FOUND | HandoverResult> {
  if (!(await isSupport(userId))) return { ok: false, code: "FORBIDDEN" };
  const deal = await loadDeal(dealId);
  if (!deal) return NOT_FOUND;
  const evidence = await db.documentVersion.findFirst({ where: { id: versionId, docType: EVIDENCE, inputsSnapshot: { path: ["dealId"], equals: dealId } }, select: { id: true } });
  if (!evidence) return NOT_FOUND;
  const record = await db.purchasePriceRecord.findUnique({ where: { dealId }, select: { id: true, evidenceDocVersionId: true } });
  if (!record || (record.evidenceDocVersionId && record.evidenceDocVersionId !== versionId)) return { ok: false, code: "NOT_READY" };
  if (!record.evidenceDocVersionId) {
    if (deal.status !== "HANDING_OVER") return { ok: false, code: "NOT_READY" };
    await db.$transaction(async (tx) => {
      const { count } = await tx.purchasePriceRecord.updateMany({ where: { id: record.id, evidenceDocVersionId: null }, data: { evidenceDocVersionId: versionId } });
      if (count === 0) return; // a parallel verification of the same evidence won
      await tx.documentVersion.update({ where: { id: versionId }, data: { reviewedById: userId, reviewedAt: new Date() } });
      await auditTx(tx, { actorId: userId, action: "handover.completion.verify", entityType: "PurchasePriceRecord", entityId: record.id, dealVersionId: deal.agreedVersionId!, environment, metadata: { evidenceDocVersionId: versionId } });
    });
  }
  const h = await db.handover.findUniqueOrThrow({ where: { dealId } });
  return advance(deal, h, userId, undefined, environment, billing);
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
