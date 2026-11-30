import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { FakeBillingProvider } from "@/lib/providers/fakes/billing";
import { dealOnCase, dealWorld, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
// The handover stores the signed mandate contract (C03): an in-memory bucket stands in for MinIO.
const storageDown = vi.hoisted(() => ({ signed: false }));
vi.mock("@/lib/providers/storage", () => {
  const bucket = new Map<string, { content: Buffer; contentType: string }>();
  const put = async (key: string, content: Buffer, contentType: string) => {
    if (storageDown.signed && key.endsWith(".signed.html")) throw new Error("storage outage");
    bucket.set(key, { content, contentType });
  };
  return { storage: { put, get: async (key: string) => bucket.get(key)! } };
});
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { approveDeal, confirmDeal, proposeTerms } = await import("@/lib/services/deals");
const { runHandover } = await import("@/lib/services/handover");
const { default: DealPage } = await import("@/app/[locale]/(panel)/panel/dohoda/[id]/page");

const page = async (userId: string, id: string) => {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
  return renderToStaticMarkup(await DealPage({ params: Promise.resolve({ locale: "cs", id }), searchParams: Promise.resolve({}) }));
};

let w: DealWorld;
let n = 0;

const D2 = { bindingMoment: "SECOND_APPROVAL", feePaidBeforeU3: false, purchasePriceBeforeU3: true, contractSignature: "SANDBOX_QES", completionVerifiedBy: "SUPPORT" };

beforeAll(async () => {
  w = await dealWorld(db);
  await db.config.create({ data: { key: "d2", environment: "sandbox", status: "TEST", value: D2 } });
});

// A COLLECT deal of A with B on a fresh case, agreed by both sides (A16): AGREED, one FeeCharge.
async function agreedCollectDeal() {
  const { f } = w;
  const kase = await db.case.create({
    data: { reference: `CZ-A18-${++n}`, ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "1000.00", currency: "CZK" },
  });
  const versionId = await dealOnCase(db, kase.id, f.A, f.B);
  expect(await approveDeal(f.A.user.id, f.A.org.id, versionId, "sandbox")).toMatchObject({ ok: true });
  const agreed = await confirmDeal(f.B.user.id, f.B.org.id, versionId, `agree-${n}`, "sandbox");
  if (!agreed.ok) throw new Error(agreed.code);
  return { caseId: kase.id, dealId: agreed.dealId, feeChargeIds: agreed.feeChargeIds };
}

describe("T22 outage during handover and invoicing", () => {
  it("the billing provider fails after AGREED: BLOCKED with the error, no CaseRight, one FeeCharge", async () => {
    const { f } = w;
    const { caseId, dealId } = await agreedCollectDeal();
    const billing = new FakeBillingProvider();
    billing.outage = true;

    const r = await runHandover(f.B.user.id, f.B.org.id, dealId, "sandbox", billing);

    expect(r).toMatchObject({ ok: true, status: "BLOCKED", lastError: expect.stringContaining("FEE_INVOICE") });
    expect(await db.handover.findUniqueOrThrow({ where: { dealId }, select: { status: true, lastError: true } })).toEqual({
      status: "BLOCKED",
      lastError: expect.stringContaining("FEE_INVOICE"),
    });
    expect(await db.caseRight.count({ where: { caseId } })).toBe(0);
    expect(await db.feeCharge.count({ where: { dealId } })).toBe(1);
    expect(billing.invoices.size).toBe(0);
  });

  it("after the fix, Zopakovat → DONE under the same Deal and FeeCharge IDs: 2 calls, 1 invoice, the mandate right", async () => {
    const { f } = w;
    const { caseId, dealId, feeChargeIds } = await agreedCollectDeal();
    const billing = new FakeBillingProvider();
    billing.outage = true;
    expect(await runHandover(f.B.user.id, f.B.org.id, dealId, "sandbox", billing)).toMatchObject({ status: "BLOCKED" });

    billing.outage = false;
    const r = await runHandover(f.A.user.id, f.A.org.id, dealId, "sandbox", billing);

    expect(r).toMatchObject({ ok: true, status: "DONE", lastError: null });
    expect(billing.calls).toBe(2);
    expect([...billing.invoices.keys()]).toEqual(feeChargeIds);
    expect((await db.feeCharge.findMany({ where: { dealId }, select: { id: true } })).map((c) => c.id)).toEqual(feeChargeIds);
    expect(await db.deal.findUniqueOrThrow({ where: { id: dealId }, select: { status: true } })).toEqual({ status: "HANDED_OVER" });
    expect(await db.handover.count({ where: { dealId } })).toBe(1);
    expect(await db.caseRight.findMany({ where: { caseId }, select: { orgId: true, kind: true, sourceDealId: true, revokedAt: true } })).toEqual([
      { orgId: f.B.org.id, kind: "AGENCY_MANDATE", sourceDealId: dealId, revokedAt: null },
    ]);
    expect(await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { collectionStatus: true, activeDealId: true } })).toEqual({ collectionStatus: "AWARDED", activeDealId: dealId });

    // Running it again changes nothing: still one right, one invoice.
    expect(await runHandover(f.A.user.id, f.A.org.id, dealId, "sandbox", billing)).toMatchObject({ status: "DONE" });
    expect(billing.calls).toBe(2);
    expect(await db.caseRight.count({ where: { caseId } })).toBe(1);
  });

  it("the package step fails (D3 reveals no parties): U3 not active; after the fix a retry → DONE", async () => {
    const { f } = w;
    const { caseId, dealId } = await agreedCollectDeal();
    const billing = new FakeBillingProvider();
    const d3 = { key_environment: { key: "d3", environment: "sandbox" as const } };
    const d3value = (await db.config.findUniqueOrThrow({ where: d3 })).value as Record<string, string | number>;
    await db.config.update({ where: d3, data: { value: { ...d3value, revealPartiesAt: "NEVER" } } });
    try {
      expect(await runHandover(f.B.user.id, f.B.org.id, dealId, "sandbox", billing)).toMatchObject({ status: "BLOCKED", lastError: "PACKAGE: PARTIES_NOT_REVEALED" });
      expect(await db.caseRight.count({ where: { caseId } })).toBe(0);
      expect(await db.handoverPackage.count({ where: { dealId } })).toBe(0);
      expect(billing.calls).toBe(0); // the steps after the failed one did not run
    } finally {
      await db.config.update({ where: d3, data: { value: d3value } });
    }

    expect(await runHandover(f.B.user.id, f.B.org.id, dealId, "sandbox", billing)).toMatchObject({ status: "DONE", lastError: null });
    expect(await db.caseRight.count({ where: { caseId, kind: "AGENCY_MANDATE" } })).toBe(1);
    expect(await db.handoverPackage.count({ where: { dealId } })).toBe(1);
    const steps = (await db.handover.findUniqueOrThrow({ where: { dealId } })).steps as { key: string; status: string }[];
    expect(steps.map((s) => [s.key, s.status])).toEqual([
      ["PACKAGE", "DONE"],
      ["CONTRACT", "DONE"],
      ["FEE_INVOICE", "DONE"],
    ]);
  });

  it("rights activate only with the last step: a failure in that transaction leaves no right and the step not done", async () => {
    const { f } = w;
    const { caseId, dealId } = await agreedCollectDeal();
    const billing = new FakeBillingProvider();
    await db.$executeRawUnsafe(`CREATE FUNCTION t22_refuse() RETURNS trigger AS 'BEGIN RAISE EXCEPTION ''t22 forced''; END;' LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(`CREATE TRIGGER t22_refuse BEFORE INSERT ON "CaseRight" FOR EACH ROW EXECUTE FUNCTION t22_refuse()`);
    try {
      await expect(runHandover(f.B.user.id, f.B.org.id, dealId, "sandbox", billing)).rejects.toThrow(/t22 forced/);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER t22_refuse ON "CaseRight"`);
      await db.$executeRawUnsafe(`DROP FUNCTION t22_refuse()`);
    }
    expect(await db.caseRight.count({ where: { caseId } })).toBe(0);
    const h = await db.handover.findUniqueOrThrow({ where: { dealId } });
    expect(h.status).not.toBe("DONE");
    expect((h.steps as { key: string; status: string }[]).find((s) => s.key === "FEE_INVOICE")?.status).toBe("PENDING");
    expect(await db.deal.findUniqueOrThrow({ where: { id: dealId }, select: { status: true } })).toEqual({ status: "HANDING_OVER" });

    expect(await runHandover(f.B.user.id, f.B.org.id, dealId, "sandbox", billing)).toMatchObject({ status: "DONE" });
    expect(billing.calls).toBe(2);
    expect(billing.invoices.size).toBe(1);
    expect(await db.caseRight.count({ where: { caseId } })).toBe(1);
  });

  it("SELL waits for the purchase price confirmations and the reviewed completion evidence, then the owner changes", async () => {
    const { f, channel, caseId } = w;
    const ownerRight = await db.caseRight.create({ data: { caseId, orgId: f.A.org.id, kind: "OWNER" } });
    const p = await proposeTerms(f.A.user.id, f.A.org.id, channel.B, { price: "250000", packageDocVersionIds: [w.doc1] }, "sandbox");
    if (!p.ok) throw new Error(p.code);
    expect(await approveDeal(f.A.user.id, f.A.org.id, p.versionId, "sandbox")).toMatchObject({ ok: true });
    expect(await confirmDeal(f.B.user.id, f.B.org.id, p.versionId, "sell-1", "sandbox")).toMatchObject({ ok: true, status: "AGREED" });
    const billing = new FakeBillingProvider();
    const run = () => runHandover(f.A.user.id, f.A.org.id, p.dealId, "sandbox", billing);
    const waiting = (r: Awaited<ReturnType<typeof run>>) => ("steps" in r ? r.steps.find((s) => s.status === "WAITING")?.waitingFor : undefined);

    const r1 = await run();
    expect(r1).toMatchObject({ status: "PENDING", lastError: null });
    expect(waiting(r1)).toBe("PURCHASE_PRICE_CONFIRMATION");
    const record = await db.purchasePriceRecord.findUniqueOrThrow({ where: { dealId: p.dealId } });
    expect(record.amount.toFixed(2)).toBe("250000.00");

    await db.purchasePriceRecord.update({ where: { id: record.id }, data: { sellerConfirmedAt: new Date(), buyerConfirmedAt: new Date() } });
    expect(waiting(await run())).toBe("COMPLETION_EVIDENCE");
    expect(await db.caseRight.count({ where: { caseId, sourceDealId: p.dealId } })).toBe(0);

    await db.purchasePriceRecord.update({ where: { id: record.id }, data: { evidenceDocVersionId: w.doc2 } }); // reviewed by support (sharedDoc)
    expect(await run()).toMatchObject({ status: "DONE" });
    expect(billing.invoices.size).toBe(1);
    expect(await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { ownerOrgId: true, origin: true, activeDealId: true } })).toEqual({
      ownerOrgId: f.B.org.id,
      origin: "PURCHASED",
      activeDealId: null,
    });
    expect((await db.caseRight.findUniqueOrThrow({ where: { id: ownerRight.id } })).revokedAt).toEqual(expect.any(Date));
    const rights = await db.caseRight.findMany({ where: { caseId, revokedAt: null }, select: { orgId: true, kind: true } });
    expect(rights).toEqual(
      expect.arrayContaining([
        { orgId: f.B.org.id, kind: "OWNER" },
        { orgId: f.A.org.id, kind: "ARCHIVE_READONLY" },
      ]),
    );
    expect(rights).toHaveLength(2);
    expect(await db.auditLog.count({ where: { action: "handover.done", entityType: "Handover" } })).toBeGreaterThan(0);
  });

  it("the deal screen shows the blocked step with its error and Zopakovat; once done, no button", async () => {
    const { f } = w;
    const { dealId } = await agreedCollectDeal();
    const billing = new FakeBillingProvider();
    billing.outage = true;
    await runHandover(f.B.user.id, f.B.org.id, dealId, "sandbox", billing);

    const blocked = await page(f.A.user.id, dealId);
    expect(blocked).toContain('data-handover="BLOCKED"');
    expect(blocked).toContain('data-step="FEE_INVOICE" data-step-status="FAILED"');
    expect(blocked).toContain("Poslední chyba: FEE_INVOICE: fake billing outage");
    expect(blocked).toContain("Zopakovat");

    billing.outage = false;
    await runHandover(f.B.user.id, f.B.org.id, dealId, "sandbox", billing);
    const done = await page(f.B.user.id, dealId);
    expect(done).toContain('data-handover="DONE"');
    expect(done).not.toContain("Zopakovat");
  });

  it("only an owner of either side runs it, and only after AGREED", async () => {
    const { f } = w;
    const { dealId } = await agreedCollectDeal();
    expect(await runHandover(f.C.user.id, f.C.org.id, dealId, "sandbox", new FakeBillingProvider())).toMatchObject({ ok: false });
    expect(await runHandover(null, f.A.org.id, dealId, "sandbox", new FakeBillingProvider())).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await db.handover.count({ where: { dealId } })).toBe(0);

    const kase = await db.case.create({
      data: { reference: `CZ-A18-${++n}`, ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "1000.00", currency: "CZK" },
    });
    const versionId = await dealOnCase(db, kase.id, f.A, f.B);
    const open = await db.dealVersion.findUniqueOrThrow({ where: { id: versionId }, select: { dealId: true } });
    expect(await runHandover(f.A.user.id, f.A.org.id, open.dealId, "sandbox", new FakeBillingProvider())).toEqual({ ok: false, code: "NOT_AGREED" });
    expect(await db.handover.count({ where: { dealId: open.dealId } })).toBe(0);
  });

  it("storage fails while the mandate is being signed (C03): BLOCKED at CONTRACT, never reported signed, one contract document", async () => {
    const { f } = w;
    const { caseId, dealId } = await agreedCollectDeal();
    storageDown.signed = true;
    try {
      expect(await runHandover(f.B.user.id, f.B.org.id, dealId, "sandbox", new FakeBillingProvider())).toMatchObject({ status: "BLOCKED", lastError: expect.stringContaining("CONTRACT") });
    } finally {
      storageDown.signed = false;
    }
    // The signatures went through but the signed artifact was not stored: a retry stays blocked, no right.
    expect(await runHandover(f.B.user.id, f.B.org.id, dealId, "sandbox", new FakeBillingProvider())).toMatchObject({ status: "BLOCKED", lastError: "CONTRACT: MANDATE_NOT_SIGNED" });
    expect(await db.generatedDocument.count({ where: { caseId, type: "AGENCY_MANDATE" } })).toBe(1);
    expect(await db.signatureRequest.count({ where: { document: { caseId } } })).toBe(1);
    expect(await db.caseRight.count({ where: { caseId } })).toBe(0);
  });
});
