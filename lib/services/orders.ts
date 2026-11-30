import { Prisma, type AppEnvironment } from "@prisma/client";
import { db } from "@/lib/db";
import { productionGate, type NotReady } from "@/lib/services/readiness";
import { guard, guardAudited, type GuardFailure } from "@/lib/services/guard";
import { pragueToday } from "@/lib/services/interest";
import { documentPriceList, documentTerms, generateCaseDocument, type DocumentTerms, type GeneratedDocumentType } from "@/lib/services/documents";

// Stub (A04): only the policy check. Real orders arrive with A10/B-stage tickets.
export async function placeOrder(
  userId: string | null,
  orgId: string,
  environment: AppEnvironment,
): Promise<GuardFailure | { ok: false; code: "NOT_IMPLEMENTED" }> {
  const allowed = await guardAudited(userId, "order.place", { kind: "org", orgId }, environment);
  if (!allowed.ok) return allowed;
  return { ok: false, code: "NOT_IMPLEMENTED" };
}

// ---------- one-off document orders (B13) ----------

// The price shown before the order button: included in the firm's plan, or the one-off price.
export async function quoteDocument(
  userId: string | null,
  caseId: string,
  type: GeneratedDocumentType,
  environment: AppEnvironment,
): Promise<DocumentTerms | GuardFailure> {
  const allowed = await guard(userId, "document.upload", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  const c = await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { ownerOrgId: true } });
  return documentTerms(db, c.ownerOrgId, type, environment, await documentPriceList(environment));
}

type OrderResult = Awaited<ReturnType<typeof generateCaseDocument>> | NotReady | { ok: true; orderId: string; replay: true };

// The acting person confirms the shown price and the document is generated (binding, like a package).
// Included in the plan → generated with no Order and no charge. Otherwise one Order + one
// FeeCharge(ONE_OFF_DOCUMENT) with the document, in one transaction. The idempotency key comes from the
// rendered form: a repeat (or a parallel double click) generates and charges nothing more.
export async function orderDocument(
  userId: string | null,
  caseId: string,
  type: GeneratedDocumentType,
  idempotencyKey: string,
  environment: AppEnvironment,
  asOf = pragueToday(),
): Promise<OrderResult> {
  const reads = await guard(userId, "document.upload", { kind: "case", caseId });
  if (!reads.ok) return reads;
  const { ownerOrgId } = await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { ownerOrgId: true } });
  const allowed = await guardAudited(userId, "order.place", { kind: "org", orgId: ownerOrgId }, environment);
  if (!allowed.ok) return allowed;
  const notReady = await productionGate(db, "manage", environment);
  if (notReady) return notReady;

  // The key belongs to this order only: same firm, case and document type.
  const replay = async () => {
    const seen = await db.order.findUnique({ where: { idempotencyKey }, select: { id: true, orgId: true, kind: true, ref: true, priceSnapshot: true } });
    if (!seen) return null;
    const same = seen.orgId === ownerOrgId && seen.kind === "ONE_OFF_DOCUMENT" && seen.ref === type && (seen.priceSnapshot as { caseId?: string }).caseId === caseId;
    return same ? { ok: true as const, orderId: seen.id, replay: true as const } : { ok: false as const, code: "NOT_FOUND" as const };
  };
  const seen = await replay();
  if (seen) return seen;
  try {
    return await generateCaseDocument(userId, caseId, type, environment, asOf, { idempotencyKey, acting: allowed.acting });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const raced = await replay();
      if (raced) return raced;
    }
    throw e;
  }
}
