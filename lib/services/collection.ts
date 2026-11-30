import { z } from "zod";
import type { AppEnvironment, CaseOrigin, CaseStatus, CollectionAction, Payment, PromiseToPay, Prisma } from "@prisma/client";
import type { Language } from "@prisma/client";
import { db } from "@/lib/db";
import { audit, auditTx } from "@/lib/audit";
import { providers } from "@/lib/providers";
import { assertTransition } from "@/lib/domain/case-machine";
import { computeCaseProgress } from "@/lib/domain/payments-progress";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { t } from "@/lib/i18n/t";
import type { Locale } from "@/lib/i18n/locales";
import { notifyOrgUsers, notifyAdmins } from "@/lib/services/notify";
import { agencyWorkspaceCaseWhere, collectionState } from "@/lib/services/agency-workspace";

// ---------- agencyOnboard ----------

const onboardSchema = z.object({
  agencyId: z.string().min(1),
  licenses: z.array(
    z.object({
      countryCode: z.enum(["CZ", "SK"]),
      licenseType: z.enum(["collection", "law_firm", "CSD_authorization"]),
      number: z.string().min(1),
      validUntil: z.date().optional(),
    }),
  ),
  jurisdictions: z.array(
    z.object({
      countryCode: z.enum(["CZ", "SK"]),
      specialties: z.array(z.enum(["b2b", "b2c", "rent", "ecommerce", "services", "other"])),
      languages: z.array(z.string() as unknown as z.ZodType<Language>),
      capacity: z.number().int().min(0).max(10000),
    }),
  ),
});

export type AgencyOnboardInput = z.infer<typeof onboardSchema>;

export async function agencyOnboard(i: AgencyOnboardInput): Promise<void> {
  const parsed = onboardSchema.parse(i);
  const agency = await db.agency.findUniqueOrThrow({ where: { id: parsed.agencyId }, include: { organization: true } });

  await db.$transaction([
    db.agencyLicense.deleteMany({ where: { agencyId: parsed.agencyId } }),
    db.agencyLicense.createMany({
      data: parsed.licenses.map((l) => ({
        agencyId: parsed.agencyId,
        countryCode: l.countryCode,
        licenseType: l.licenseType,
        number: l.number,
        validUntil: l.validUntil,
      })),
    }),
    db.agencyJurisdiction.deleteMany({ where: { agencyId: parsed.agencyId } }),
    db.agencyJurisdiction.createMany({
      data: parsed.jurisdictions.map((j) => ({
        agencyId: parsed.agencyId,
        countryCode: j.countryCode,
        specialties: j.specialties,
        languages: j.languages,
        capacity: j.capacity,
      })),
    }),
  ]);

  await audit({
    actorRole: "AGENCY_MEMBER",
    action: "agency.onboard_submitted",
    entityType: "Agency",
    entityId: parsed.agencyId,
    metadata: { licenses: parsed.licenses.length, jurisdictions: parsed.jurisdictions.length },
  });

  if (agency.status === "pending") {
    await notifyAdmins("agency.pending_vetting", { agencyId: parsed.agencyId, name: agency.organization.legalName });
  }
}

// ---------- ownership + status guards ----------

// The case this agency holds an unrevoked AGENCY_MANDATE right on (C03): rights, never Award.
async function requireMandatedCase(caseId: string, agencyId: string) {
  const agency = await db.agency.findUniqueOrThrow({ where: { id: agencyId }, select: { organizationId: true } });
  const kase = await db.case.findFirst({
    where: agencyWorkspaceCaseWhere(agency.organizationId, caseId),
    include: { debtor: true, ownerOrg: true },
  });
  if (!kase) throw new Error(`Case ${caseId} has no mandate of agency ${agencyId}`);
  return kase;
}

const ACTIVE_COLLECTION_STATUSES = ["IN_COLLECTION", "PARTIALLY_RECOVERED", "LEGAL_ESCALATION"] as const;

function assertActiveCollection(status: string | null): void {
  if (!ACTIVE_COLLECTION_STATUSES.includes(status as (typeof ACTIVE_COLLECTION_STATUSES)[number])) {
    throw new Error(`Case status ${status} is not an active collection state`);
  }
}

// The collection status lives in Case.status for legacy cases and in collectionStatus for new ones.
function setCollectionStatus(tx: Prisma.TransactionClient, caseId: string, origin: CaseOrigin, to: CaseStatus) {
  return tx.case.update({ where: { id: caseId }, data: origin === "LEGACY" ? { status: to } : { collectionStatus: to } });
}

// A new case handed over to the agency (AWARDED) starts collection with the agency's first step, as
// the signed award contract did for legacy cases (C03). Runs in the caller's transaction with its own
// audit row. Returns the active status or throws.
async function enterCollection(
  tx: Prisma.TransactionClient,
  kase: { id: string; origin: CaseOrigin; status: CaseStatus; collectionStatus: CaseStatus | null },
  agencyId: string,
  environment: AppEnvironment,
): Promise<CaseStatus> {
  const status = collectionState(kase);
  if (kase.origin !== "LEGACY" && status === "AWARDED") {
    assertTransition("AWARDED", "IN_COLLECTION");
    await setCollectionStatus(tx, kase.id, kase.origin, "IN_COLLECTION");
    await tx.caseEvent.create({ data: { caseId: kase.id, type: "state_change", fromState: "AWARDED", toState: "IN_COLLECTION" } });
    await auditTx(tx, { actorRole: "AGENCY_MEMBER", action: "collection.started", entityType: "Case", entityId: kase.id, metadata: { agencyId }, environment });
    return "IN_COLLECTION";
  }
  assertActiveCollection(status);
  return status!;
}

// ---------- logAction ----------

const DEBTOR_TEMPLATES = ["payment_reminder", "final_notice"] as const;

const logActionSchema = z.object({
  caseId: z.string().min(1),
  agencyId: z.string().min(1),
  type: z.enum(["call", "email", "letter", "sms", "note"]),
  outcome: z.string().max(2000).optional(),
  message: z.object({ template: z.enum(DEBTOR_TEMPLATES), toDebtor: z.literal(true) }).optional(),
});

export type LogActionInput = z.infer<typeof logActionSchema>;

export async function logAction(i: LogActionInput, environment: AppEnvironment): Promise<CollectionAction> {
  const parsed = logActionSchema.parse(i);
  const kase = await requireMandatedCase(parsed.caseId, parsed.agencyId);

  const action = await db.$transaction(async (tx) => {
    await enterCollection(tx, kase, parsed.agencyId, environment);
    const action = await tx.collectionAction.create({
      data: {
        caseId: parsed.caseId,
        agencyId: parsed.agencyId,
        type: parsed.type,
        outcome: parsed.outcome,
      },
    });
    await auditTx(tx, {
      actorRole: "AGENCY_MEMBER",
      action: "collection.action_logged",
      entityType: "CollectionAction",
      entityId: action.id,
      metadata: { caseId: parsed.caseId, type: parsed.type },
      environment,
    });
    return action;
  });

  if (parsed.message) {
    const locale = kase.language.toLowerCase() as Locale;
    const dict = await getDictionary(locale);
    const vars = {
      caseReference: kase.reference,
      amount: kase.amount.toString(),
      creditorName: kase.ownerOrg.legalName,
    };
    const subject = t(dict, `comms.${parsed.message.template}.subject`, vars, locale);
    const body = t(dict, `comms.${parsed.message.template}.body`, vars, locale);

    await db.debtorCommunication.create({
      data: {
        caseId: parsed.caseId,
        agencyId: parsed.agencyId,
        channel: "email",
        template: parsed.message.template,
        body,
      },
    });

    if (kase.debtor.email) {
      await providers(kase.jurisdiction).email.send({
        to: kase.debtor.email,
        template: `debtor.${parsed.message.template}`,
        language: locale,
        payload: { subject, body },
      });
    }
  }

  return action;
}

// ---------- recordPromiseToPay ----------

const promiseSchema = z.object({
  caseId: z.string().min(1),
  agencyId: z.string().min(1),
  amount: z.string().regex(/^\d+\.\d{2}$/),
  dueDate: z.date(),
});

export type RecordPromiseToPayInput = z.infer<typeof promiseSchema>;

export async function recordPromiseToPay(i: RecordPromiseToPayInput, environment: AppEnvironment): Promise<PromiseToPay> {
  const parsed = promiseSchema.parse(i);
  const kase = await requireMandatedCase(parsed.caseId, parsed.agencyId);

  return db.$transaction(async (tx) => {
    await enterCollection(tx, kase, parsed.agencyId, environment);
    const promise = await tx.promiseToPay.create({
      data: {
        caseId: parsed.caseId,
        agencyId: parsed.agencyId,
        amount: parsed.amount,
        dueDate: parsed.dueDate,
      },
    });
    await tx.caseEvent.create({
      data: {
        caseId: parsed.caseId,
        type: "promise_to_pay",
        payload: { amount: parsed.amount, dueDate: parsed.dueDate.toISOString() },
      },
    });
    await auditTx(tx, {
      actorRole: "AGENCY_MEMBER",
      action: "collection.promise_recorded",
      entityType: "PromiseToPay",
      entityId: promise.id,
      metadata: { caseId: parsed.caseId, amount: parsed.amount },
      environment,
    });
    return promise;
  });
}

// ---------- recordDebtorPayment ----------

const paymentSchema = z.object({
  caseId: z.string().min(1),
  agencyId: z.string().min(1),
  amount: z.string().regex(/^\d+\.\d{2}$/),
  currency: z.string().min(1),
  method: z.enum(["bank_transfer", "cash", "card", "other"]),
  receivedAt: z.date(),
});

export type RecordDebtorPaymentInput = z.infer<typeof paymentSchema>;

export async function recordDebtorPayment(i: RecordDebtorPaymentInput, recordedById: string): Promise<Payment> {
  const parsed = paymentSchema.parse(i);
  if (Number(parsed.amount) <= 0) throw new Error("Payment amount must be > 0");

  const kase = await requireMandatedCase(parsed.caseId, parsed.agencyId);
  // New cases record debtor payments through recordPayment (B04), which keeps the one balance.
  if (kase.origin !== "LEGACY") throw new Error(`Case ${parsed.caseId} records payments through recordPayment`);
  assertActiveCollection(kase.status);
  if (parsed.currency !== kase.currency) {
    throw new Error(`Payment currency ${parsed.currency} does not match case currency ${kase.currency}`);
  }

  const priorPayments = await db.payment.findMany({ where: { caseId: parsed.caseId } });
  const progress = computeCaseProgress(kase.amount.toString(), [
    ...priorPayments.map((p) => ({ amount: p.amount.toString(), status: p.status })),
    { amount: parsed.amount, status: "RECEIVED" },
  ]);

  const payment = await db.payment.create({
    data: {
      caseId: parsed.caseId,
      amount: parsed.amount,
      currency: parsed.currency,
      method: parsed.method,
      status: "RECEIVED",
      isPartial: !progress.isFullyRecovered,
      receivedAt: parsed.receivedAt,
      recordedById,
    },
  });

  let toStatus: "RECOVERED" | "PARTIALLY_RECOVERED" | null = null;
  if (progress.isFullyRecovered) {
    toStatus = "RECOVERED";
  } else if ((kase.status === "IN_COLLECTION" || kase.status === "LEGAL_ESCALATION") && progress.nextStatus === "PARTIALLY_RECOVERED") {
    toStatus = "PARTIALLY_RECOVERED";
  }

  if (toStatus && toStatus !== kase.status) {
    assertTransition(kase.status, toStatus);
    await db.case.update({ where: { id: parsed.caseId }, data: { status: toStatus } });
    await db.caseEvent.create({
      data: {
        caseId: parsed.caseId,
        type: "state_change",
        fromState: kase.status,
        toState: toStatus,
      },
    });
  }

  await db.caseEvent.create({
    data: {
      caseId: parsed.caseId,
      type: "payment",
      payload: { amount: parsed.amount, currency: parsed.currency, method: parsed.method },
    },
  });

  await audit({
    actorId: recordedById,
    actorRole: "AGENCY_MEMBER",
    action: "collection.payment_recorded",
    entityType: "Payment",
    entityId: payment.id,
    metadata: { caseId: parsed.caseId, amount: parsed.amount },
  });

  await notifyOrgUsers(kase.ownerOrgId, "payment.received", {
    caseId: parsed.caseId,
    reference: kase.reference,
    amount: parsed.amount,
    currency: parsed.currency,
  });

  return payment;
}

// ---------- updateCaseStatusByAgency ----------

export async function updateCaseStatusByAgency(
  caseId: string,
  agencyId: string,
  to: "LEGAL_ESCALATION" | "UNRECOVERABLE",
  note: string,
  environment: AppEnvironment,
): Promise<void> {
  if (to === "UNRECOVERABLE" && note.trim().length === 0) {
    throw new Error("A note is required to mark a case unrecoverable");
  }

  const kase = await requireMandatedCase(caseId, agencyId);

  await db.$transaction(async (tx) => {
    const from = await enterCollection(tx, kase, agencyId, environment);
    assertTransition(from, to);
    await setCollectionStatus(tx, caseId, kase.origin, to);
    await tx.caseEvent.create({
      data: {
        caseId,
        type: "state_change",
        fromState: from,
        toState: to,
        payload: { note },
      },
    });
    if (to === "LEGAL_ESCALATION") {
      await tx.legalEscalation.create({
        data: { caseId, status: "quoted" },
      });
    }
    await auditTx(tx, {
      actorRole: "AGENCY_MEMBER",
      action: "collection.status_updated",
      entityType: "Case",
      entityId: caseId,
      metadata: { to, note },
      environment,
    });
  });

  await notifyOrgUsers(kase.ownerOrgId, `case.${to.toLowerCase()}`, {
    caseId,
    reference: kase.reference,
    note,
  });
}
