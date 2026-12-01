import { randomUUID } from "node:crypto";
import type { AppEnvironment, DocumentType, GeneratedDocument, ManageStage, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx, withAudit } from "@/lib/audit";
import { sha256hex } from "@/lib/ids";
import { guard, type Acting, type GuardFailure } from "@/lib/services/guard";
import { billingState } from "@/lib/services/subscriptions";
import { ConfigMissing, ConfigNotApproved, getConfig, type ConfigValue } from "@/lib/config";
import { activeSupportAccess } from "@/lib/services/support-access";
import { documentQrSvg, issueDocumentLink } from "@/lib/services/document-links";
import { caseInterest, pragueToday } from "@/lib/services/interest";
import { missingFields, requiredFieldsSchema, type TemplateField } from "@/lib/domain/template-fields";
import { manageTransitions } from "@/lib/domain/manage-stage";
import { ISSUED_DOC_TYPES } from "@/lib/domain/presuit";
import { providers } from "@/lib/providers";
import { storage } from "@/lib/providers/storage";
import { RENDER_TIMEOUT_MS } from "@/lib/providers/gotenberg-renderer";
import { renderLayout, templateFrame, formatMoney, formatDate, type TemplateLanguage } from "@/lib/templates/layout";
import { fmtDateTime } from "@/lib/i18n/format";
import { claimStatement, type DocumentInputs } from "@/lib/templates/claim-statement";
import { reminder } from "@/lib/templates/reminder";
import { presuitDraft } from "@/lib/templates/presuit-draft";
import { lawsuitDraft } from "@/lib/templates/lawsuit-draft";
import { evidenceList } from "@/lib/templates/evidence-list";
import { escapeHtml } from "@/lib/templates/escape";
import { agencyMandate, mandate, type AgencyMandateInputs, type MandateInputs } from "@/lib/templates/mandate";
import { gdprNotice, type GdprNoticeInputs } from "@/lib/templates/gdpr-notice";
import { awardContract, type AwardContractInputs } from "@/lib/templates/award-contract";
import { settlement, type SettlementInputs } from "@/lib/templates/settlement";
import { assignmentContract, type AssignmentContractInputs } from "@/lib/templates/assignment-contract";
import { assignmentNotice, type AssignmentNoticeInputs } from "@/lib/templates/assignment-notice";

const TEMPLATE_IDS: Partial<Record<DocumentType, string>> = {
  MANDATE: "ts:mandate@1",
  AGENCY_MANDATE: "ts:agency-mandate@1",
  ASSIGNMENT_CONTRACT: "ts:assignment-contract@1",
  ASSIGNMENT_NOTICE: "ts:assignment-notice@1",
  GDPR_NOTICE: "ts:gdpr-notice@1",
  AWARD_CONTRACT: "ts:award-contract@1",
  SETTLEMENT: "ts:settlement@1",
  INSTALLMENT_PLAN: "ts:settlement@1",
  PAYMENT_RECEIPT: "ts:receipt@1",
  DEBTOR_NOTICE: "ts:debtor-notice@1",
};

interface ReceiptInputs {
  caseReference: string;
  payerName: string;
  amount: string;
  currency: string;
  paymentDate: string;
}

const receiptTitles: Record<TemplateLanguage, string> = {
  CS: "Potvrzení o přijaté platbě",
  SK: "Potvrdenie o prijatej platbe",
  EN: "Payment Receipt",
};

function renderReceipt(inputs: ReceiptInputs, lang: TemplateLanguage): { title: string; html: string } {
  const amount = formatMoney(inputs.amount, inputs.currency, lang);
  const date = formatDate(new Date(inputs.paymentDate), lang);
  const title = receiptTitles[lang];
  const caseReference = escapeHtml(inputs.caseReference);
  const payerName = escapeHtml(inputs.payerName);

  const bodyByLang: Record<TemplateLanguage, string> = {
    CS: `<h1>${title}</h1>
<p>Případ: <strong>${caseReference}</strong></p>
<p>Potvrzujeme přijetí platby od <strong>${payerName}</strong> ve výši
<strong>${amount}</strong> dne ${date}.</p>`,
    SK: `<h1>${title}</h1>
<p>Prípad: <strong>${caseReference}</strong></p>
<p>Potvrdzujeme prijatie platby od <strong>${payerName}</strong> vo výške
<strong>${amount}</strong> dňa ${date}.</p>`,
    EN: `<h1>${title}</h1>
<p>Case: <strong>${caseReference}</strong></p>
<p>We confirm receipt of a payment from <strong>${payerName}</strong> in the amount of
<strong>${amount}</strong> on ${date}.</p>`,
  };

  return { title, html: renderLayout(title, bodyByLang[lang], lang) };
}

interface DebtorNoticeInputs {
  agencyName: string;
  debtorName: string;
  caseReference: string;
  amount: string;
  currency: string;
  dueDate: string;
}

const noticeTitles: Record<TemplateLanguage, string> = {
  CS: "Výzva k úhradě dluhu",
  SK: "Výzva na úhradu dlhu",
  EN: "Debtor Notice",
};

function renderDebtorNotice(inputs: DebtorNoticeInputs, lang: TemplateLanguage): { title: string; html: string } {
  const amount = formatMoney(inputs.amount, inputs.currency, lang);
  const dueDate = formatDate(new Date(inputs.dueDate), lang);
  const title = noticeTitles[lang];
  const agencyName = escapeHtml(inputs.agencyName);
  const debtorName = escapeHtml(inputs.debtorName);
  const caseReference = escapeHtml(inputs.caseReference);

  const bodyByLang: Record<TemplateLanguage, string> = {
    CS: `<h1>${title}</h1>
<p>Vážený/á ${debtorName},</p>
<p>vymáhací agentura <strong>${agencyName}</strong> byla pověřena vymáháním Vaší pohledávky
č. <strong>${caseReference}</strong> ve výši <strong>${amount}</strong>, splatné dne ${dueDate}.
Žádáme Vás o úhradu dlužné částky nebo o kontaktování agentury za účelem dohody o splátkách.</p>`,
    SK: `<h1>${title}</h1>
<p>Vážený/á ${debtorName},</p>
<p>vymáhacia agentúra <strong>${agencyName}</strong> bola poverená vymáhaním Vašej pohľadávky
č. <strong>${caseReference}</strong> vo výške <strong>${amount}</strong>, splatnej dňa ${dueDate}.
Žiadame Vás o úhradu dlžnej sumy alebo o kontaktovanie agentúry za účelom dohody o splátkach.</p>`,
    EN: `<h1>${title}</h1>
<p>Dear ${debtorName},</p>
<p>The collection agency <strong>${agencyName}</strong> has been engaged to recover your claim
no. <strong>${caseReference}</strong> in the amount of <strong>${amount}</strong>, due on ${dueDate}.
Please settle the outstanding amount or contact the agency to arrange an installment plan.</p>`,
  };

  return { title, html: renderLayout(title, bodyByLang[lang], lang) };
}

function renderByType(
  type: DocumentType,
  language: TemplateLanguage,
  inputs: Record<string, unknown>,
): { title: string; html: string } {
  switch (type) {
    case "MANDATE":
      return mandate({ ...inputs, language } as MandateInputs);
    case "AGENCY_MANDATE":
      return agencyMandate(inputs as unknown as AgencyMandateInputs);
    case "ASSIGNMENT_CONTRACT":
      return assignmentContract(inputs as unknown as AssignmentContractInputs);
    case "ASSIGNMENT_NOTICE":
      return assignmentNotice(inputs as unknown as AssignmentNoticeInputs);
    case "GDPR_NOTICE":
      return gdprNotice({ ...inputs, language } as GdprNoticeInputs);
    case "AWARD_CONTRACT":
      return awardContract({ ...inputs, language } as AwardContractInputs);
    case "SETTLEMENT":
    case "INSTALLMENT_PLAN":
      return settlement({ ...inputs, language } as SettlementInputs);
    case "PAYMENT_RECEIPT":
      return renderReceipt(inputs as unknown as ReceiptInputs, language);
    case "DEBTOR_NOTICE":
      return renderDebtorNotice(inputs as unknown as DebtorNoticeInputs, language);
    default:
      throw new Error("template not implemented: " + type);
  }
}

export async function generateDocument(i: {
  caseId?: string;
  orgId?: string;
  type: DocumentType;
  language: TemplateLanguage;
  countryCode: string;
  inputs: Record<string, unknown>;
}): Promise<GeneratedDocument> {
  const templateId = TEMPLATE_IDS[i.type];
  if (!templateId) throw new Error("template not implemented: " + i.type);

  const row = await db.generatedDocument.create({
    data: {
      caseId: i.caseId,
      type: i.type,
      templateId,
      language: i.language,
      objectKey: "",
      sha256: "",
      inputs: i.inputs as object,
    },
  });

  try {
    const rendered = renderByType(i.type, i.language, i.inputs);
    const html = rendered.html
      .replace("{{DOCUMENT_ID}}", row.id)
      .replace("{{GENERATED_AT}}", new Date().toISOString());

    const { content, contentType, ext } = await providers(i.countryCode).renderer.render(html);
    const sha256 = sha256hex(content);
    const objectKey = i.caseId
      ? `case/${i.caseId}/docs/${row.id}.${ext}`
      : `org/${i.orgId}/docs/${row.id}.${ext}`;

    await storage.put(objectKey, content, contentType);

    return await db.generatedDocument.update({
      where: { id: row.id },
      data: { objectKey, sha256 },
    });
  } catch (err) {
    await db.generatedDocument.delete({ where: { id: row.id } }).catch(() => {});
    throw err;
  }
}

// ---------- document versions (A08) ----------

export const UPLOAD_KINDS = ["invoice", "contract", "delivery", "comms", "iou", "other"] as const;
export const UPLOAD_TYPES: Record<string, string> = { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg" };
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

// An upload on the case card's Dokumenty tab: a new OWNER_ONLY version of its type, stored under an
// opaque key, with its QR link (A09). The original file name is not kept anywhere.
export async function uploadDocumentVersion(
  userId: string | null,
  caseId: string,
  input: { docType: string; file: { name: string; type: string; bytes: Buffer } },
  environment: AppEnvironment,
): Promise<{ ok: true; id: string; linkToken: string } | GuardFailure | { ok: false; code: "BAD_FILE" }> {
  const allowed = await guard(userId, "document.upload", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const ext = UPLOAD_TYPES[input.file.type];
  const kindOk = (UPLOAD_KINDS as readonly string[]).includes(input.docType);
  if (!ext || !kindOk || input.file.bytes.length === 0 || input.file.bytes.length > MAX_UPLOAD_BYTES) {
    return { ok: false, code: "BAD_FILE" };
  }

  const { actor, acting } = allowed;
  const objectKey = `case/${caseId}/versions/${randomUUID()}.${ext}`;
  await storage.put(objectKey, input.file.bytes, input.file.type);
  return withAudit(async (tx) => {
    const last = await tx.documentVersion.findFirst({ where: { caseId, docType: input.docType }, orderBy: { version: "desc" }, select: { version: true } });
    const row = await tx.documentVersion.create({
      data: {
        caseId,
        docType: input.docType,
        version: (last?.version ?? 0) + 1,
        authorUserId: actor.userId,
        authorRole: actor.memberships.find((m) => m.orgId === acting.actingForOrgId)!.role,
        purpose: "CASE_FILE",
        visibility: "OWNER_ONLY",
        origin: "UPLOADED",
        objectKey,
        sha256: sha256hex(input.file.bytes),
      },
      select: { id: true },
    });
    const linkToken = await issueDocumentLink(tx, row.id);
    return {
      result: { ok: true as const, id: row.id, linkToken },
      audit: { actorId: actor.userId, action: "document.uploaded", entityType: "DocumentVersion", entityId: row.id, environment, ...acting, metadata: { caseId } },
    };
  });
}

// A download through /api/doc/[id]: the policy is checked on every call, the file goes out under the
// opaque name dokument-<versionId>.<ext>, and each download writes an ExportLog row. A support read
// (break-glass) also writes an audit row with the SupportAccess reason.
export async function downloadDocumentVersion(
  userId: string | null,
  versionId: string,
  environment: AppEnvironment,
): Promise<{ ok: true; content: Buffer; contentType: string; fileName: string } | GuardFailure> {
  const allowed = await guard(userId, "document.read", { kind: "document", documentVersionId: versionId });
  if (!allowed.ok) return allowed;
  const { actor, acting } = allowed;
  const v = await db.documentVersion.findUniqueOrThrow({ where: { id: versionId }, select: { caseId: true, objectKey: true } });
  const { content, contentType } = await storage.get(v.objectKey);
  const access = allowed.breakGlass ? await activeSupportAccess(actor.userId, v.caseId) : null;
  if (allowed.breakGlass && !access) return { ok: false, code: "FORBIDDEN" }; // expired between the two reads

  await db.$transaction(async (tx) => {
    await tx.exportLog.create({ data: { userId: actor.userId, orgId: acting.actingForOrgId, documentVersionId: versionId, kind: "DOCUMENT_DOWNLOAD" } });
    if (access) {
      await auditTx(tx, {
        actorId: actor.userId,
        action: "support.document.read",
        entityType: "DocumentVersion",
        entityId: versionId,
        reason: access.reason,
        metadata: { supportAccessId: access.id, caseId: v.caseId, ownerOrgId: acting.actingForOrgId },
        environment,
      });
    }
  });
  const ext = v.objectKey.slice(v.objectKey.lastIndexOf(".") + 1);
  return { ok: true, content, contentType, fileName: `dokument-${versionId}.${ext}` };
}

// ---------- documents from the template registry (B06) ----------

// stage: the working drafts move the case one step (spec §6) when generated from `from`; regenerating
// at a later working stage leaves the stage alone; any other stage refuses. Without `to` the document
// moves nothing (the reminder: sending it moves ACTIVE → REMINDED, B11).
type StageStep = { from: ManageStage; to?: ManageStage; later: ManageStage[] };
export type GeneratedDocumentType = "CLAIM_STATEMENT" | "REMINDER" | "PRESUIT_DRAFT" | "LAWSUIT_DRAFT" | "EVIDENCE_LIST";
const GENERATED: Record<GeneratedDocumentType, { docType: string; render: (inputs: DocumentInputs) => { title: string; body: string }; stage?: StageStep }> = {
  CLAIM_STATEMENT: { docType: "claim-statement", render: claimStatement },
  REMINDER: { docType: "reminder", render: reminder, stage: { from: "ACTIVE", later: ["REMINDED"] } },
  PRESUIT_DRAFT: {
    docType: "presuit-draft",
    render: presuitDraft,
    stage: { from: "REMINDED", to: "PRESUIT_DRAFTED", later: ["PRESUIT_DRAFTED", "PRESUIT_SENT", "LAWSUIT_DRAFTED", "WITH_ATTORNEY"] },
  },
  // The lawsuit draft follows the sent pre-suit demand (PRESUIT_SENT, B15), as the stage machine has it.
  LAWSUIT_DRAFT: {
    docType: "lawsuit-draft",
    render: lawsuitDraft,
    stage: { from: "PRESUIT_SENT", to: "LAWSUIT_DRAFTED", later: ["LAWSUIT_DRAFTED", "WITH_ATTORNEY"] },
  },
  EVIDENCE_LIST: { docType: "evidence-list", render: evidenceList },
};

// ---------- what a document costs the firm (B13) ----------

export type DocumentPrice = { price: string; currency: string; vatPct: string };
type PriceList = Pick<ConfigValue<"d6">, "graceDays" | "documents">;

// Config.d6 for the order gate, read before any transaction (getConfig uses the global client).
// Unreadable (missing, or TEST in production) = grace 0 and no document to order.
export async function documentPriceList(environment: AppEnvironment): Promise<PriceList> {
  try {
    const { graceDays, documents } = await getConfig("d6", environment);
    return { graceDays, documents };
  } catch (e) {
    if (e instanceof ConfigMissing || e instanceof ConfigNotApproved) return { graceDays: 0, documents: [] };
    throw e;
  }
}

export type DocumentTerms =
  | { ok: true; included: true }
  | { ok: true; included: false; price: DocumentPrice }
  | { ok: false; code: "NO_PLAN" | "DOCUMENT_NOT_AVAILABLE" };

// Nothing when the firm's plan includes the type (Plan.includedDocTypes, O1/O2), else the one-off
// price from Config.d6.documents; no price for it = it cannot be ordered.
export async function documentTerms(
  client: Prisma.TransactionClient,
  orgId: string,
  type: GeneratedDocumentType,
  environment: AppEnvironment,
  prices: PriceList,
): Promise<DocumentTerms> {
  const state = await billingState(client, orgId, environment, prices.graceDays);
  if (!state.ok) return state;
  if (state.value.plan.includedDocTypes.includes(type)) return { ok: true, included: true };
  const offer = prices.documents.find((d) => d.docType === type);
  if (!offer) return { ok: false, code: "DOCUMENT_NOT_AVAILABLE" };
  return { ok: true, included: false, price: { price: offer.price, currency: offer.currency, vatPct: offer.vatPct } };
}

type Refusal =
  | { ok: false; code: "ORDER_REQUIRED"; price: DocumentPrice } // not in the plan: a confirmed one-off order first (B13)
  | { ok: false; code: "NO_PLAN" | "DOCUMENT_NOT_AVAILABLE" }
  | { ok: false; code: "MISSING_FIELDS"; fields: TemplateField[] }
  | { ok: false; code: "TEMPLATE_NOT_FOUND" } // no active template for the case's country and language
  | { ok: false; code: "TEMPLATE_NOT_APPROVED" } // production: a NOTICE or CONTRACT still PLACEHOLDER
  | { ok: false; code: "WRONG_STAGE"; stage: ManageStage } // a working draft before its step (spec §6)
  | { ok: false; code: "DISPUTED" }; // a dispute blocks every escalation step until resumed (spec §6)

// The checks before a render (spec §6, §11, B13): template, dispute, stage step, required fields, plan
// terms. Shared by the generator (under the Case lock) and the case card's buttons (U01), so a button
// is enabled exactly when generating would pass.
async function generationCheck(
  tx: Prisma.TransactionClient,
  caseId: string,
  type: GeneratedDocumentType,
  environment: AppEnvironment,
  asOf: string,
  prices: PriceList,
) {
  const { stage } = GENERATED[type];
  const c = await tx.case.findUniqueOrThrow({
    where: { id: caseId },
    select: {
      reference: true,
      currency: true,
      jurisdiction: true,
      language: true,
      debtorKind: true,
      allocationMode: true,
      allocationReason: true,
      interestMode: true,
      manageStage: true,
      disputeState: true,
      ownerOrgId: true,
      ownerOrg: { select: { legalName: true, vatId: true } },
      debtor: { select: { name: true, vatId: true, address: true } },
      claimItems: { select: { confirmedAt: true } },
    },
  });
  const template = await tx.documentTemplate.findFirst({
    where: { type, countryCode: c.jurisdiction, language: c.language, active: true },
    orderBy: { version: "desc" },
  });
  if (!template) return { ok: false as const, code: "TEMPLATE_NOT_FOUND" as const };
  if (environment === "production" && template.status !== "ATTORNEY_APPROVED" && (template.kind === "NOTICE" || template.kind === "CONTRACT")) {
    return { ok: false as const, code: "TEMPLATE_NOT_APPROVED" as const };
  }

  if (stage && c.disputeState === "DISPUTED") return { ok: false as const, code: "DISPUTED" as const };
  const next = stage?.to && c.manageStage === stage.from && manageTransitions[stage.from].includes(stage.to) ? stage.to : null;
  if (stage && c.manageStage !== stage.from && !stage.later.includes(c.manageStage)) return { ok: false as const, code: "WRONG_STAGE" as const, stage: c.manageStage };

  const interest = await caseInterest(tx, caseId, asOf);
  const missing = missingFields(requiredFieldsSchema.parse(template.requiredFields), {
    reference: c.reference,
    creditor: { name: c.ownerOrg.legalName },
    debtor: { name: c.debtor.name, address: c.debtor.address },
    items: c.claimItems.map((i) => ({ confirmed: i.confirmedAt !== null })),
    interestOk: interest.ok,
  });
  // Every registry template prints the balance, so a calculation without a result never renders.
  if (missing.length > 0 || !interest.ok) return { ok: false as const, code: "MISSING_FIELDS" as const, fields: missing.length > 0 ? missing : ["interest" as const] };

  const terms = await documentTerms(tx, c.ownerOrgId, type, environment, prices);
  if (!terms.ok) return terms;
  return { ok: true as const, c, template, next, interest, terms };
}

// The documents the case card offers to generate (U01), in the order of the SPRAVOVAT steps.
export const CARD_DOCUMENTS = ["REMINDER", "PRESUIT_DRAFT", "LAWSUIT_DRAFT"] as const satisfies readonly GeneratedDocumentType[];

export type DocumentButton =
  | { type: GeneratedDocumentType; state: "ready" }
  | { type: GeneratedDocumentType; state: "order"; price: DocumentPrice } // not in the plan: one-off order (B13)
  | { type: GeneratedDocumentType; state: "blocked"; refusal: Exclude<Refusal, { code: "ORDER_REQUIRED" }> | { ok: false; code: "NOT_ISSUED" } };

// What each card button would do now, by the generator's own checks (a read; nothing written). The
// lawsuit draft waiting on a pre-suit letter the attorney has not issued yet says so (NOT_ISSUED).
export async function documentButtons(
  userId: string | null,
  caseId: string,
  environment: AppEnvironment,
  asOf = pragueToday(),
): Promise<{ ok: true; buttons: DocumentButton[] } | GuardFailure> {
  const allowed = await guard(userId, "document.upload", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const prices = await documentPriceList(environment);
  const buttons: DocumentButton[] = [];
  for (const type of CARD_DOCUMENTS) {
    const r = await generationCheck(db, caseId, type, environment, asOf, prices);
    if (r.ok) {
      buttons.push(r.terms.included ? { type, state: "ready" } : { type, state: "order", price: r.terms.price });
    } else if (r.code === "WRONG_STAGE" && type === "LAWSUIT_DRAFT" && r.stage === "PRESUIT_DRAFTED") {
      const issued = await db.documentVersion.count({ where: { caseId, docType: ISSUED_DOC_TYPES.REVIEW_PRESUIT, supersededAt: null } });
      buttons.push({ type, state: "blocked", refusal: issued === 0 ? { ok: false, code: "NOT_ISSUED" } : r });
    } else {
      buttons.push({ type, state: "blocked", refusal: r });
    }
  }
  return { ok: true, buttons };
}

// Generates a document from the newest active template for the case's country and language (spec §11):
// the template's required fields are checked against the confirmed case data (a refusal writes nothing),
// the calculation is the card's (caseInterest as of asOf), the page carries the template's labels and the
// version's QR, and inputsSnapshot + templateId + sha256 make the version reproducible. A new version
// supersedes the previous one of the same type. A type the firm's plan does not include needs `order`
// (orderDocument, after the binding order.place check): the Order and its FeeCharge are written in the
// same transaction as the document, so a refusal or a failed render charges nothing.
export async function generateCaseDocument(
  userId: string | null,
  caseId: string,
  type: GeneratedDocumentType,
  environment: AppEnvironment,
  asOf = pragueToday(),
  order?: { idempotencyKey: string; acting: Acting },
): Promise<{ ok: true; id: string; version: number; orderId?: string } | GuardFailure | Refusal> {
  const allowed = await guard(userId, "document.upload", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const { actor, acting } = allowed;
  const { docType, render } = GENERATED[type];
  const prices = await documentPriceList(environment);

  // The render (Gotenberg: up to RENDER_TIMEOUT_MS) runs inside this transaction, so its timeout is
  // sized past the render's rather than Prisma's 5 s default.
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM "Case" WHERE id = ${caseId} FOR UPDATE`;
    const checked = await generationCheck(tx, caseId, type, environment, asOf, prices);
    if (!checked.ok) return checked;
    const { c, template, next, interest, terms } = checked;
    let orderId: string | undefined;
    if (!terms.included) {
      if (!order) return { ok: false as const, code: "ORDER_REQUIRED" as const, price: terms.price };
      // A second submit of the same key waits on the Case lock, then fails here on the unique key
      // (P2002) and rolls back: orderDocument answers it as a replay.
      const placed = await tx.order.create({
        data: {
          orgId: c.ownerOrgId,
          kind: "ONE_OFF_DOCUMENT",
          ref: type,
          priceSnapshot: { caseId, docType: type, ...terms.price },
          confirmedById: actor.userId,
          confirmedAt: new Date(),
          idempotencyKey: order.idempotencyKey,
        },
        select: { id: true },
      });
      const charge = await tx.feeCharge.create({
        data: { kind: "ONE_OFF_DOCUMENT", orderId: placed.id, payerOrgId: c.ownerOrgId, amount: terms.price.price, currency: terms.price.currency, vatPct: terms.price.vatPct },
        select: { id: true },
      });
      await auditTx(tx, {
        actorId: actor.userId,
        action: "document.ordered",
        entityType: "Order",
        entityId: placed.id,
        environment,
        ...order.acting,
        metadata: { caseId, docType: type, feeChargeId: charge.id },
      });
      orderId = placed.id;
    }

    const caseFile = await tx.documentVersion.findMany({
      where: { caseId, supersededAt: null, docType: { not: docType } },
      orderBy: { createdAt: "asc" },
      select: { id: true, docType: true, version: true, origin: true, createdAt: true },
    });
    const dispatches = await tx.dispatch.findMany({
      where: { documentVersion: { caseId }, status: { in: ["ACCEPTED", "DELIVERED"] } },
      orderBy: { at: "asc" },
      select: { documentVersionId: true, channel: true, recipient: true, contentSha256: true, at: true, documentVersion: { select: { docType: true } } },
    });
    const inputs: DocumentInputs = {
      asOf,
      reference: c.reference,
      currency: c.currency,
      creditor: { name: c.ownerOrg.legalName, vatId: c.ownerOrg.vatId },
      debtor: { name: c.debtor.name, vatId: c.debtor.vatId, address: c.debtor.address as DocumentInputs["debtor"]["address"] },
      interest: {
        mode: c.interestMode,
        basis: interest.basis,
        order: c.allocationMode === "PRINCIPAL_ONLY" ? "PRINCIPAL_ONLY" : c.debtorKind,
        orderReason: c.allocationReason,
        items: interest.items,
      },
      balance: interest.balance,
      caseFile: caseFile.map((v) => ({ ...v, createdAt: v.createdAt.toISOString() })),
      dispatches: dispatches.map(({ documentVersion, at, ...d }) => ({ ...d, docType: documentVersion.docType, at: at.toISOString() })),
    };

    const last = await tx.documentVersion.findFirst({ where: { caseId, docType }, orderBy: { version: "desc" }, select: { version: true } });
    const version = (last?.version ?? 0) + 1;
    await tx.documentVersion.updateMany({ where: { caseId, docType, supersededAt: null }, data: { supersededAt: new Date() } });
    const row = await tx.documentVersion.create({
      data: {
        caseId,
        docType,
        version,
        authorUserId: actor.userId,
        authorRole: actor.memberships.find((m) => m.orgId === acting.actingForOrgId)!.role,
        purpose: "CASE_FILE",
        visibility: "OWNER_ONLY",
        origin: "GENERATED",
        templateId: template.id,
        inputsSnapshot: inputs as unknown as Prisma.InputJsonValue,
        objectKey: "",
        sha256: "",
      },
      select: { id: true },
    });
    const token = await issueDocumentLink(tx, row.id);
    const { title, body } = render(inputs);
    const html = renderLayout(title, body, "CS", await documentQrSvg(token), templateFrame(template))
      .replace("{{DOCUMENT_ID}}", row.id)
      .replace("{{GENERATED_AT}}", fmtDateTime(new Date(), "cs"));
    const { content, contentType, ext } = await providers(c.jurisdiction).renderer.render(html);
    const objectKey = `case/${caseId}/versions/${randomUUID()}.${ext}`;
    await storage.put(objectKey, content, contentType);
    await tx.documentVersion.update({ where: { id: row.id }, data: { objectKey, sha256: sha256hex(content) } });
    if (next) await tx.case.update({ where: { id: caseId }, data: { manageStage: next } });
    await auditTx(tx, {
      actorId: actor.userId,
      action: "document.generated",
      entityType: "DocumentVersion",
      entityId: row.id,
      environment,
      ...acting,
      metadata: { caseId, templateId: template.id, templateVersion: template.version, templateStatus: template.status, ...(next && { manageStage: next }), ...(orderId && { orderId }) },
    });
    return { ok: true as const, id: row.id, version, ...(orderId && { orderId }) };
  }, { timeout: RENDER_TIMEOUT_MS + 10_000 });
}
