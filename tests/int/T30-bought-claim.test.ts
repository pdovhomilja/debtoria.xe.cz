import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { FakeBillingProvider } from "@/lib/providers/fakes/billing";
import { dealWorld, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
// MinIO is the outside boundary: an in-memory bucket stands in for it (contracts, notice, evidence).
const bucket = vi.hoisted(() => new Map<string, { content: Buffer; contentType: string }>());
vi.mock("@/lib/providers/storage", () => ({
  storage: {
    put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }),
    get: async (key: string) => bucket.get(key)!,
  },
}));

let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { proposeTerms, approveDeal, confirmDeal } = await import("@/lib/services/deals");
const { runHandover, confirmPurchasePrice, uploadCompletionEvidence, completionQueue, verifyCompletion } = await import("@/lib/services/handover");
const { default: DealPage } = await import("@/app/[locale]/(panel)/panel/dohoda/[id]/page");
const { default: CompletionPage } = await import("@/app/[locale]/admin/dokonceni/page");
const signIn = async (userId: string) => {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000) } })).id;
};
const dealPage = async (userId: string) => {
  await signIn(userId);
  return renderToStaticMarkup(await DealPage({ params: Promise.resolve({ locale: "cs", id: dealId }), searchParams: Promise.resolve({}) }));
};
const completionPage = async (userId: string) => {
  await signIn(userId);
  return renderToStaticMarkup(await CompletionPage({ params: Promise.resolve({ locale: "cs" }), searchParams: Promise.resolve({}) }));
};
const pdf = { type: "application/pdf", bytes: Buffer.from("%PDF-1.4 výpis z účtu: úplata zaplacena") };

const D2 = { bindingMoment: "SECOND_APPROVAL", feePaidBeforeU3: false, purchasePriceBeforeU3: true, contractSignature: "SANDBOX_QES", completionVerifiedBy: "SUPPORT" };
const html = (objectKey: string) => bucket.get(objectKey)!.content.toString("utf8");

let w: DealWorld;
let dealId: string;
let versionId: string;
let evidenceId: string;
const billing = new FakeBillingProvider();

beforeAll(async () => {
  w = await dealWorld(db);
  const { f, channel, caseId } = w;
  await db.config.create({ data: { key: "d2", environment: "sandbox", status: "TEST", value: D2 } });
  await db.caseRight.create({ data: { caseId, orgId: f.A.org.id, kind: "OWNER" } });
  const p = await proposeTerms(f.A.user.id, f.A.org.id, channel.B, { price: "250000", packageDocVersionIds: [w.doc1] }, "sandbox");
  if (!p.ok) throw new Error(p.code);
  dealId = p.dealId;
  versionId = p.versionId;
  expect(await approveDeal(f.A.user.id, f.A.org.id, versionId, "sandbox")).toMatchObject({ ok: true });
  expect(await confirmDeal(f.B.user.id, f.B.org.id, versionId, "t30-agree", "sandbox")).toMatchObject({ ok: true, status: "AGREED" });
});

describe("T30 bought claim: sale completion and change of owner (D03)", () => {
  it("the assignment contract is generated from the agreed version and signed by both approvers; the handover waits for the price", async () => {
    const { f, caseId } = w;
    const r = await runHandover(f.A.user.id, f.A.org.id, dealId, "sandbox", billing);
    expect(r).toMatchObject({ ok: true, status: "PENDING" });
    const steps = "steps" in r ? r.steps : [];
    expect(steps.map((s) => [s.key, s.status])).toEqual([
      ["PACKAGE", "DONE"],
      ["CONTRACT", "DONE"],
      ["FEE_INVOICE", "DONE"],
      ["PURCHASE_PRICE", "WAITING"],
      ["COMPLETION", "PENDING"],
      ["NOTICE", "PENDING"],
    ]);

    const docs = await db.generatedDocument.findMany({ where: { caseId, type: "ASSIGNMENT_CONTRACT" }, include: { signatureReq: { include: { signatures: true } } } });
    expect(docs).toHaveLength(1);
    expect(docs[0].inputs).toMatchObject({ dealVersionId: versionId, assignor: f.A.org.legalName, assignee: f.B.org.legalName, price: { amount: "250000.00", currency: "CZK" } });
    expect(docs[0].signatureReq?.status).toBe("SIGNED");
    expect(docs[0].signatureReq?.signatures.map((s) => [s.signerRole, s.signerUserId, s.status]).sort()).toEqual(
      [
        ["assignee", f.B.user.id, "SIGNED"],
        ["assignor", f.A.user.id, "SIGNED"],
        ["platform", null, "SIGNED"],
      ].sort(),
    );
    const contract = html(docs[0].objectKey);
    expect(contract).toContain("Smlouva o postoupení pohledávky");
    expect(contract).toContain("250");
    expect(contract).toContain(versionId);
    expect(steps.find((s) => s.key === "CONTRACT")?.ref).toMatchObject({ generatedDocumentId: docs[0].id });
    expect(await dealPage(f.B.user.id)).toContain('data-sell="confirm-price"');
  });

  it("the purchase price is confirmed by each side once; a worker or an outsider cannot; until both confirm the handover waits", async () => {
    const { f } = w;
    expect(await confirmPurchasePrice(f.A_w.user.id, f.A.org.id, dealId, "sandbox", billing)).toMatchObject({ ok: false });
    expect(await confirmPurchasePrice(f.C.user.id, f.C.org.id, dealId, "sandbox", billing)).toMatchObject({ ok: false });

    const b = await confirmPurchasePrice(f.B.user.id, f.B.org.id, dealId, "sandbox", billing);
    expect(b).toMatchObject({ ok: true, status: "PENDING" });
    expect("steps" in b && b.steps.find((s) => s.status === "WAITING")?.waitingFor).toBe("PURCHASE_PRICE_CONFIRMATION");
    const once = await db.purchasePriceRecord.findUniqueOrThrow({ where: { dealId } });
    expect(once.buyerConfirmedAt).toEqual(expect.any(Date));
    expect(once.sellerConfirmedAt).toBeNull();

    // A replay by B keeps the first confirmation.
    await confirmPurchasePrice(f.B.user.id, f.B.org.id, dealId, "sandbox", billing);
    expect((await db.purchasePriceRecord.findUniqueOrThrow({ where: { dealId } })).buyerConfirmedAt).toEqual(once.buyerConfirmedAt);

    const a = await confirmPurchasePrice(f.A.user.id, f.A.org.id, dealId, "sandbox", billing);
    expect("steps" in a && a.steps.find((s) => s.status === "WAITING")?.waitingFor).toBe("COMPLETION_EVIDENCE");
    expect(await db.auditLog.count({ where: { action: "handover.price.confirm", entityId: once.id } })).toBe(2);
  });

  it("with the completion not evidenced the owner is still A: an upload alone changes nothing, only support verifies", async () => {
    const { f, caseId } = w;
    expect(await uploadCompletionEvidence(f.C.user.id, f.C.org.id, dealId, pdf, "sandbox")).toMatchObject({ ok: false });
    expect(await uploadCompletionEvidence(f.B.user.id, f.B.org.id, dealId, { type: "text/plain", bytes: Buffer.from("x") }, "sandbox")).toEqual({ ok: false, code: "BAD_FILE" });
    const up = await uploadCompletionEvidence(f.B.user.id, f.B.org.id, dealId, pdf, "sandbox");
    if (!up.ok) throw new Error(up.code);
    evidenceId = up.id;

    const kase = await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { ownerOrgId: true, activeDealId: true } });
    expect(kase).toEqual({ ownerOrgId: f.A.org.id, activeDealId: dealId });
    expect(await db.caseRight.count({ where: { caseId, orgId: f.B.org.id, kind: "OWNER" } })).toBe(0);
    expect(await verifyCompletion(f.A.user.id, dealId, evidenceId, "sandbox", billing)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { ownerOrgId: true } })).toEqual({ ownerOrgId: f.A.org.id });

    const admin = await completionPage(f.S.user.id);
    expect(admin).toContain(`data-evidence="${evidenceId}"`);
    expect(admin).toContain(`/cs/admin/dokonceni/${evidenceId}/evidence`);
    expect(admin).toContain("Ověřit a dokončit");
    await expect(completionPage(f.A.user.id)).rejects.toMatchObject({ digest: expect.stringContaining("NEXT_REDIRECT") });
    expect(await dealPage(f.B.user.id)).toContain('data-sell="completion-evidence"');

    const queue = await completionQueue();
    expect(queue).toEqual([expect.objectContaining({ dealId, caseReference: "CZ-A12-F1", price: { amount: "250000.00", currency: "CZK" }, evidence: [expect.objectContaining({ id: evidenceId })] })]);
  });

  it("after support confirms the owner is B: same case ID and balance, 0 additional FeeCharge, the price only in PurchasePriceRecord", async () => {
    const { f, caseId } = w;
    const before = await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { amount: true } });
    const fees = await db.feeCharge.count();

    const r = await verifyCompletion(f.S.user.id, dealId, evidenceId, "sandbox", billing);
    expect(r).toMatchObject({ ok: true, status: "DONE" });
    expect(await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { id: true, ownerOrgId: true, origin: true, activeDealId: true, amount: true } })).toEqual({
      id: caseId,
      ownerOrgId: f.B.org.id,
      origin: "PURCHASED",
      activeDealId: null,
      amount: before.amount,
    });
    const rights = await db.caseRight.findMany({ where: { caseId }, select: { orgId: true, kind: true, revokedAt: true } });
    expect(rights.filter((x) => !x.revokedAt).map((x) => [x.orgId, x.kind]).sort()).toEqual([
      [f.A.org.id, "ARCHIVE_READONLY"],
      [f.B.org.id, "OWNER"],
    ].sort());
    expect(rights.find((x) => x.orgId === f.A.org.id && x.kind === "OWNER")?.revokedAt).toEqual(expect.any(Date));
    expect(await db.deal.findUniqueOrThrow({ where: { id: dealId }, select: { status: true } })).toEqual({ status: "HANDED_OVER" });

    // The fee: the one charge of the agreement, nothing for the transfer. The price: one record, never a fee or a debtor payment.
    expect(await db.feeCharge.count()).toBe(fees);
    expect(await db.feeCharge.count({ where: { dealId } })).toBe(1);
    expect(await db.payment.count({ where: { caseId } })).toBe(0);
    const record = await db.purchasePriceRecord.findUniqueOrThrow({ where: { dealId } });
    expect([record.amount.toFixed(2), record.evidenceDocVersionId]).toEqual(["250000.00", evidenceId]);
    expect(await db.documentVersion.findUniqueOrThrow({ where: { id: evidenceId }, select: { reviewedById: true } })).toEqual({ reviewedById: f.S.user.id });
    expect(await db.auditLog.count({ where: { action: "handover.completion.verify", actorId: f.S.user.id } })).toBe(1);

    // The debtor notice of assignment, prepared for the new owner.
    const notice = await db.generatedDocument.findFirstOrThrow({ where: { caseId, type: "ASSIGNMENT_NOTICE" } });
    expect(html(notice.objectKey)).toContain("Oznámení o postoupení pohledávky");
    expect(html(notice.objectKey)).toContain(f.D.name);
    expect(html(notice.objectKey)).toContain(f.B.org.legalName);

    const page = await dealPage(f.B.user.id);
    expect(page).toContain(`href="/api/files/${notice.objectKey}"`);
    expect(page).toContain('data-handover="DONE"');

    // A replay changes nothing.
    expect(await verifyCompletion(f.S.user.id, dealId, evidenceId, "sandbox", billing)).toMatchObject({ ok: true, status: "DONE" });
    expect(await db.caseRight.count({ where: { caseId } })).toBe(rights.length);
    expect(await db.generatedDocument.count({ where: { caseId, type: "ASSIGNMENT_NOTICE" } })).toBe(1);
    expect(await completionQueue()).toEqual([]);
  });
});
