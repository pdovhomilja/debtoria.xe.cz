import { z } from "zod";
import { Prisma, type AppEnvironment, type ManageStage } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx, withAudit } from "@/lib/audit";
import { caseReference } from "@/lib/ids";
import { assertManageTransition } from "@/lib/domain/manage-stage";
import { activationVerdict, slotPeriod } from "@/lib/domain/slots";
import { billingState, graceDays } from "@/lib/services/subscriptions";
import { guard, type GuardFailure } from "@/lib/services/guard";
import { uploadDocumentVersion } from "@/lib/services/documents";

// Claim intake for SPRAVOVAT (B01): a draft case with its debtor, claim items typed by hand next to
// each invoice PDF, the user's confirmation of every item, then activation, which uses one slot.

const SOURCE_SYSTEM = "manual";
// Stages in which nothing about the claim changes any more (spec §6 exits and old demo cases).
const CLOSED: ManageStage[] = ["PAID", "WRITTEN_OFF", "SOLD", "LEGACY"];

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const claimCaseInputSchema = z.object({
  debtor: z.object({
    type: z.enum(["INDIVIDUAL", "COMPANY"]),
    name: z.string().trim().min(1),
    countryCode: z.enum(["CZ", "SK"]),
    vatId: z.string().trim().min(1).optional(),
    email: z.string().trim().email().optional(), // where "Odeslat upomínku" sends (B09)
    address: z.object({ street: z.string().trim().min(1), city: z.string().trim().min(1), zip: z.string().trim().min(1) }).optional(),
  }),
  debtorKind: z.enum(["BUSINESS", "CONSUMER"]),
});

export const claimItemInputSchema = z.object({
  sourceId: z.string().trim().min(1).max(64),
  principal: z.string().regex(/^\d+(\.\d{1,2})?$/).refine((v) => Number(v) > 0),
  issueDate: date.optional(),
  dueDate: date,
  description: z.string().trim().max(500).optional(),
});

export type ClaimCaseInput = z.infer<typeof claimCaseInputSchema>;
export type ClaimItemInput = z.infer<typeof claimItemInputSchema>;
type Invalid = { ok: false; code: "INVALID" };
type Closed = { ok: false; code: "CASE_CLOSED" };
export type Duplicate = { ok: false; code: "DUPLICATE"; existing: { itemId: string; caseId: string; reference: string } };
type UploadFile = { name: string; type: string; bytes: Buffer };

async function nextReference(tx: Prisma.TransactionClient, country: string): Promise<string> {
  await tx.$executeRaw`CREATE SEQUENCE IF NOT EXISTS case_ref_seq START 1`;
  const [row] = await tx.$queryRaw<{ nextval: bigint }[]>`SELECT nextval('case_ref_seq')`;
  return caseReference(country, Number(row.nextval));
}

// Step 1: the debtor and its kind (drives § 1932 and § 3 NV later). A DRAFT case, no slot yet.
export async function createClaimCase(
  userId: string | null,
  orgId: string,
  input: ClaimCaseInput,
  environment: AppEnvironment,
): Promise<{ ok: true; caseId: string } | GuardFailure | Invalid> {
  const allowed = await guard(userId, "case.create", { kind: "org", orgId });
  if (!allowed.ok) return allowed;
  const parsed = claimCaseInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "INVALID" };
  const { debtor, debtorKind } = parsed.data;

  return withAudit(async (tx) => {
    const d = await tx.debtor.create({ data: debtor, select: { id: true } });
    const kase = await tx.case.create({
      data: {
        reference: await nextReference(tx, debtor.countryCode),
        ownerOrgId: orgId,
        debtorId: d.id,
        jurisdiction: debtor.countryCode,
        language: debtor.countryCode === "SK" ? "SK" : "CS",
        amount: "0.00",
        currency: debtor.countryCode === "SK" ? "EUR" : "CZK",
        origin: "MANUAL",
        manageStage: "DRAFT",
        debtorKind,
        rights: { create: { orgId, kind: "OWNER" } },
      },
      select: { id: true },
    });
    return {
      result: { ok: true as const, caseId: kase.id },
      audit: { actorId: allowed.actor.userId, action: "case.create", entityType: "Case", entityId: kase.id, environment, ...allowed.acting },
    };
  });
}

async function findDuplicate(ownerOrgId: string, sourceId: string, exceptItemId?: string): Promise<Duplicate | null> {
  const hit = await db.claimItem.findFirst({
    where: { ownerOrgId, sourceSystem: SOURCE_SYSTEM, sourceId, ...(exceptItemId && { id: { not: exceptItemId } }) },
    select: { id: true, caseId: true, case: { select: { reference: true } } },
  });
  return hit ? { ok: false, code: "DUPLICATE", existing: { itemId: hit.id, caseId: hit.caseId, reference: hit.case.reference } } : null;
}

// The case total and earliest due date are cached on Case (spec §5 "amount as a cached total").
async function refreshTotals(tx: Prisma.TransactionClient, caseId: string): Promise<void> {
  const agg = await tx.claimItem.aggregate({ where: { caseId }, _sum: { principal: true }, _min: { dueDate: true } });
  await tx.case.update({ where: { id: caseId }, data: { amount: agg._sum.principal ?? "0.00", dueDate: agg._min.dueDate } });
}

function isUniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
}

// Step 2: one invoice. An invoice number the owner already has (in any case) creates nothing, not even
// the file: the answer names the case it is in, so the user can update that item instead (T25).
export async function addClaimItem(
  userId: string | null,
  caseId: string,
  input: ClaimItemInput,
  file: UploadFile | null,
  environment: AppEnvironment,
): Promise<{ ok: true; itemId: string } | GuardFailure | Invalid | Closed | Duplicate | { ok: false; code: "BAD_FILE" }> {
  const allowed = await guard(userId, "claim.edit", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const parsed = claimItemInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "INVALID" };
  const item = parsed.data;
  const ownerOrgId = allowed.acting.actingForOrgId;

  const kase = await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { manageStage: true, currency: true } });
  if (CLOSED.includes(kase.manageStage)) return { ok: false, code: "CASE_CLOSED" };
  const dup = await findDuplicate(ownerOrgId, item.sourceId);
  if (dup) return dup;

  let evidenceId: string | undefined;
  if (file) {
    const up = await uploadDocumentVersion(userId, caseId, { docType: "invoice", file }, environment);
    if (!up.ok) return up;
    evidenceId = up.id;
  }

  try {
    return await withAudit(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${caseId} FOR UPDATE`;
      const row = await tx.claimItem.create({
        data: {
          caseId,
          ownerOrgId,
          sourceSystem: SOURCE_SYSTEM,
          sourceId: item.sourceId,
          principal: item.principal,
          currency: kase.currency,
          issueDate: item.issueDate ? new Date(item.issueDate) : null,
          dueDate: new Date(item.dueDate),
          description: item.description || null,
          evidenceId,
        },
        select: { id: true },
      });
      await refreshTotals(tx, caseId);
      return {
        result: { ok: true as const, itemId: row.id },
        audit: { actorId: allowed.actor.userId, action: "claim.add", entityType: "ClaimItem", entityId: row.id, environment, ...allowed.acting, metadata: { caseId, evidenceId } },
      };
    });
  } catch (e) {
    // Entered twice at the same moment: the unique index decides. The uploaded file stays as an
    // OWNER_ONLY version of the case.
    if (isUniqueViolation(e)) {
      const lost = await findDuplicate(ownerOrgId, item.sourceId);
      if (lost) return lost;
    }
    throw e;
  }
}

async function guardItem(userId: string | null, itemId: string) {
  const item = await db.claimItem.findUnique({ where: { id: itemId }, select: { caseId: true, case: { select: { manageStage: true } } } });
  if (!item) return { allowed: { ok: false, code: "NOT_FOUND" } as GuardFailure };
  return { allowed: await guard(userId, "claim.edit", { kind: "case", caseId: item.caseId }), item };
}

// The update offered on a duplicate (or a correction): the typed values replace the item's, and the
// person who submitted them confirms them by doing so.
export async function updateClaimItem(
  userId: string | null,
  itemId: string,
  input: ClaimItemInput,
  environment: AppEnvironment,
): Promise<{ ok: true } | GuardFailure | Invalid | Closed | Duplicate> {
  const { allowed, item } = await guardItem(userId, itemId);
  if (!allowed.ok) return allowed;
  const parsed = claimItemInputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "INVALID" };
  if (CLOSED.includes(item!.case.manageStage)) return { ok: false, code: "CASE_CLOSED" };
  const dup = await findDuplicate(allowed.acting.actingForOrgId, parsed.data.sourceId, itemId);
  if (dup) return dup;
  const v = parsed.data;

  try {
    return await withAudit(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${item!.caseId} FOR UPDATE`;
      await tx.claimItem.update({
        where: { id: itemId },
        data: {
          sourceId: v.sourceId,
          principal: v.principal,
          issueDate: v.issueDate ? new Date(v.issueDate) : null,
          dueDate: new Date(v.dueDate),
          description: v.description || null,
          confirmedById: allowed.actor.userId,
          confirmedAt: new Date(),
        },
      });
      await refreshTotals(tx, item!.caseId);
      return {
        result: { ok: true as const },
        audit: { actorId: allowed.actor.userId, action: "claim.update", entityType: "ClaimItem", entityId: itemId, environment, ...allowed.acting, metadata: { caseId: item!.caseId } },
      };
    });
  } catch (e) {
    if (isUniqueViolation(e)) {
      const lost = await findDuplicate(allowed.acting.actingForOrgId, v.sourceId, itemId);
      if (lost) return lost;
    }
    throw e;
  }
}

// Step 3: the user confirms the values of one item as typed. A repeat is a no-op.
export async function confirmClaimItem(userId: string | null, itemId: string, environment: AppEnvironment): Promise<{ ok: true } | GuardFailure | Closed> {
  const { allowed, item } = await guardItem(userId, itemId);
  if (!allowed.ok) return allowed;
  if (CLOSED.includes(item!.case.manageStage)) return { ok: false, code: "CASE_CLOSED" };
  await db.$transaction(async (tx) => {
    const { count } = await tx.claimItem.updateMany({ where: { id: itemId, confirmedAt: null }, data: { confirmedById: allowed.actor.userId, confirmedAt: new Date() } });
    if (count) {
      await auditTx(tx, { actorId: allowed.actor.userId, action: "claim.confirm", entityType: "ClaimItem", entityId: itemId, environment, ...allowed.acting, metadata: { caseId: item!.caseId } });
    }
  });
  return { ok: true };
}

// DRAFT → ACTIVE once every item is confirmed. Writes the case's one CaseSlot (caseId is unique, the
// row is never deleted); activating again returns the same slot. A bought case (origin PURCHASED)
// uses no slot of the buyer (O4, T30): no CaseSlot, no monthly limit, slotId null.
export async function activateCase(
  userId: string | null,
  caseId: string,
  environment: AppEnvironment,
): Promise<
  { ok: true; slotId: string | null } | GuardFailure | { ok: false; code: "NO_ITEMS" | "ITEMS_NOT_CONFIRMED" | "NOT_DRAFT" | "NO_PLAN" | "CASE_LIMIT_REACHED" | "READ_ONLY" }
> {
  const allowed = await guard(userId, "case.activate", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const grace = await graceDays(environment);

  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Case" WHERE id = ${caseId} FOR UPDATE`;
    const kase = await tx.case.findUniqueOrThrow({
      where: { id: caseId },
      select: { ownerOrgId: true, origin: true, manageStage: true, slot: { select: { id: true } }, claimItems: { select: { confirmedAt: true } } },
    });
    if (kase.slot) return { ok: true as const, slotId: kase.slot.id };
    const bought = kase.origin === "PURCHASED";
    if (bought && kase.manageStage === "ACTIVE") return { ok: true as const, slotId: null };
    if (kase.manageStage !== "DRAFT") return { ok: false as const, code: "NOT_DRAFT" as const };
    if (kase.claimItems.length === 0) return { ok: false as const, code: "NO_ITEMS" as const };
    if (kase.claimItems.some((i) => !i.confirmedAt)) return { ok: false as const, code: "ITEMS_NOT_CONFIRMED" as const };

    // The firm's monthly slots (B02): lock the firm so two activations cannot both take the last slot.
    // Lock order Case → Organization. At the limit or in READ_ONLY the case stays DRAFT.
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${kase.ownerOrgId} FOR UPDATE`;
    const billing = await billingState(tx, kase.ownerOrgId, environment, grace);
    if (!billing.ok) return billing;
    const verdict = activationVerdict(bought ? { ...billing.value, limit: null } : billing.value);
    if (!verdict.ok) return verdict;

    assertManageTransition("DRAFT", "ACTIVE");
    await tx.case.update({ where: { id: caseId }, data: { manageStage: "ACTIVE" } });
    const now = new Date();
    const slot = bought ? null : await tx.caseSlot.create({ data: { orgId: kase.ownerOrgId, period: slotPeriod(now), caseId, consumedAt: now }, select: { id: true, period: true } });
    await auditTx(tx, {
      actorId: allowed.actor.userId,
      action: "case.activate",
      entityType: "Case",
      entityId: caseId,
      environment,
      ...allowed.acting,
      metadata: slot ? { slotId: slot.id, period: slot.period } : { slotId: null, origin: "PURCHASED" },
    });
    return { ok: true as const, slotId: slot?.id ?? null };
  });
}

// The values of one item for the update form offered on a duplicate; the same guard as editing it.
export async function readClaimItem(
  userId: string | null,
  itemId: string,
): Promise<{ ok: true; value: ClaimItemInput & { id: string; caseId: string; reference: string } } | GuardFailure> {
  const { allowed } = await guardItem(userId, itemId);
  if (!allowed.ok) return allowed;
  const i = await db.claimItem.findUniqueOrThrow({ where: { id: itemId }, include: { case: { select: { reference: true } } } });
  const day = (d: Date) => d.toISOString().slice(0, 10);
  return {
    ok: true,
    value: {
      id: i.id,
      caseId: i.caseId,
      reference: i.case.reference,
      sourceId: i.sourceId,
      principal: i.principal.toFixed(2),
      issueDate: i.issueDate ? day(i.issueDate) : undefined,
      dueDate: day(i.dueDate),
      description: i.description ?? undefined,
    },
  };
}
