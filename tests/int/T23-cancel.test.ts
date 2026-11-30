import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dealOnCase, dealWorld, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { approveDeal, confirmDeal } = await import("@/lib/services/deals");
const { requestCancellation, decideCancellation } = await import("@/lib/services/corrections");
const { runHandover } = await import("@/lib/services/handover");
const { FakeBillingProvider } = await import("@/lib/providers/fakes/billing");
const { default: StornaPage } = await import("@/app/[locale]/admin/storna/page");
const { default: DealPage } = await import("@/app/[locale]/(panel)/panel/dohoda/[id]/page");

const signIn = async (userId: string) => {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
};
const storna = async (userId: string) => {
  await signIn(userId);
  return renderToStaticMarkup(await StornaPage({ params: Promise.resolve({ locale: "cs" }), searchParams: Promise.resolve({}) }));
};
const dealPage = async (userId: string, id: string) => {
  await signIn(userId);
  return renderToStaticMarkup(await DealPage({ params: Promise.resolve({ locale: "cs", id }), searchParams: Promise.resolve({}) }));
};

let w: DealWorld;
let n = 0;

const D7 = { cancelAfterAgreed: "SUPPORT_WITH_REASON", retention: null };

beforeAll(async () => {
  w = await dealWorld(db);
  await db.config.create({ data: { key: "d7", environment: "sandbox", status: "TEST", value: D7 } });
});

// A COLLECT deal of A with B on a fresh case, agreed by both sides (A16): AGREED, one FeeCharge of 1 000 Kč.
async function agreedDeal() {
  const { f } = w;
  const kase = await db.case.create({
    data: { reference: `CZ-A19-${++n}`, ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "1000.00", currency: "CZK" },
  });
  const versionId = await dealOnCase(db, kase.id, f.A, f.B);
  expect(await approveDeal(f.A.user.id, f.A.org.id, versionId, "sandbox")).toMatchObject({ ok: true });
  const agreed = await confirmDeal(f.B.user.id, f.B.org.id, versionId, `agree-${n}`, "sandbox");
  if (!agreed.ok) throw new Error(agreed.code);
  return { caseId: kase.id, dealId: agreed.dealId, versionId, feeChargeId: agreed.feeChargeIds[0] };
}

const sum = (rows: { amount: { toString(): string } }[]) => rows.reduce((s, r) => s + Number(r.amount.toString()), 0);

describe("T23 cancellation after agreement by correction record", () => {
  it("B files, support cancels with a reason and a fee of 250: CANCELLED, nothing deleted, fee + correction = 250, audit who/why/when", async () => {
    const { f } = w;
    const { caseId, dealId, versionId, feeChargeId } = await agreedDeal();
    const grant = await db.accessGrant.create({
      data: { offerId: (await db.deal.findUniqueOrThrow({ where: { id: dealId } })).offerId, granteeOrgId: f.B.org.id, purpose: "ASSESSMENT", validUntil: new Date(Date.now() + 86_400_000), termsVersion: "1" },
    });

    const req = await requestCancellation(f.B.user.id, f.B.org.id, dealId, "Dlužník zaplatil před předáním", "sandbox");
    expect(req).toMatchObject({ ok: true });
    if (!req.ok) return;

    const before = new Date();
    const r = await decideCancellation(f.S.user.id, req.requestId, { decision: "CANCEL", reason: "Platba před předáním, poplatek snížen", feeAmounts: { [feeChargeId]: "250" } }, "storno-1", "sandbox");
    expect(r).toMatchObject({ ok: true, status: "APPROVED" });

    expect(await db.deal.findUniqueOrThrow({ where: { id: dealId }, select: { status: true } })).toEqual({ status: "CANCELLED" });
    expect(await db.approval.count({ where: { dealVersionId: versionId } })).toBe(2);
    const charges = await db.feeCharge.findMany({ where: { dealId } });
    const corrections = await db.feeCorrection.findMany({ where: { feeChargeId } });
    expect(sum(charges)).toBe(1000);
    expect(sum(charges) + sum(corrections)).toBe(250);
    expect(corrections).toMatchObject([{ byUserId: f.S.user.id, reason: "Platba před předáním, poplatek snížen" }]);

    expect(await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { activeDealId: true } })).toEqual({ activeDealId: null });
    expect(await db.accessGrant.findUniqueOrThrow({ where: { id: grant.id }, select: { revokedAt: true } })).toEqual({ revokedAt: expect.any(Date) });

    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "deal.cancelled", entityId: dealId } });
    expect(audit).toMatchObject({ actorId: f.S.user.id, reason: "Platba před předáním, poplatek snížen" });
    expect(audit.createdAt.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);
    expect(await db.auditLog.count({ where: { action: "deal.cancel_request", entityId: dealId, actorId: f.B.user.id, reason: "Dlužník zaplatil před předáním" } })).toBe(1);
  });

  it("the same correction run twice, and five times at once, writes one FeeCorrection and one audit row", async () => {
    const { f } = w;
    const { dealId, feeChargeId } = await agreedDeal();
    const req = await requestCancellation(f.A.user.id, f.A.org.id, dealId, "Omyl", "sandbox");
    if (!req.ok) throw new Error(req.code);
    const decide = () => decideCancellation(f.S.user.id, req.requestId, { decision: "CANCEL", reason: "Omyl, bez poplatku", feeAmounts: { [feeChargeId]: "0" } }, "storno-2", "sandbox");

    const first = await decide();
    const again = await Promise.all([decide(), decide(), decide(), decide(), decide()]);

    expect(first).toMatchObject({ ok: true, status: "APPROVED", feeCorrectionIds: [expect.any(String)] });
    for (const r of again) expect(r).toEqual(first);
    expect(await db.feeCorrection.findMany({ where: { feeChargeId }, select: { amount: true } })).toEqual([{ amount: expect.objectContaining({}) }]);
    expect(sum(await db.feeCharge.findMany({ where: { dealId } })) + sum(await db.feeCorrection.findMany({ where: { feeChargeId } }))).toBe(0);
    expect(await db.auditLog.count({ where: { action: "deal.cancelled", entityId: dealId } })).toBe(1);
  });

  it("refusals: only an agreed deal, only either side's owner files, only support decides, a reason each time, one decision", async () => {
    const { f } = w;
    const { dealId, feeChargeId } = await agreedDeal();
    expect(await requestCancellation(f.C.user.id, f.C.org.id, dealId, "cizí", "sandbox")).toMatchObject({ ok: false });
    expect(await requestCancellation(f.B.user.id, f.B.org.id, dealId, "  ", "sandbox")).toEqual({ ok: false, code: "REASON_REQUIRED" });
    const req = await requestCancellation(f.B.user.id, f.B.org.id, dealId, "Chceme zrušit", "sandbox");
    if (!req.ok) throw new Error(req.code);
    expect(await requestCancellation(f.A.user.id, f.A.org.id, dealId, "Taky", "sandbox")).toEqual({ ok: false, code: "REQUEST_PENDING" });

    const d = { decision: "CANCEL" as const, reason: "důvod" };
    expect(await decideCancellation(f.A.user.id, req.requestId, d, "k-a", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await decideCancellation(f.S.user.id, req.requestId, { ...d, reason: "" }, "k-b", "sandbox")).toEqual({ ok: false, code: "REASON_REQUIRED" });
    expect(await decideCancellation(f.S.user.id, req.requestId, { ...d, feeAmounts: { [feeChargeId]: "1000.01" } }, "k-c", "sandbox")).toEqual({ ok: false, code: "INVALID_AMOUNT" });
    expect(await decideCancellation(f.S.user.id, req.requestId, { ...d, feeAmounts: { [feeChargeId]: "-1" } }, "k-d", "sandbox")).toEqual({ ok: false, code: "INVALID_AMOUNT" });

    // Support rejects: the deal stays AGREED, nothing in the ledgers; a later decision on it is refused.
    expect(await decideCancellation(f.S.user.id, req.requestId, { decision: "REJECT", reason: "Bez důvodu ke stornu" }, "k-e", "sandbox")).toMatchObject({ ok: true, status: "REJECTED" });
    expect(await db.deal.findUniqueOrThrow({ where: { id: dealId }, select: { status: true } })).toEqual({ status: "AGREED" });
    expect(await decideCancellation(f.S.user.id, req.requestId, d, "k-f", "sandbox")).toEqual({ ok: false, code: "ALREADY_DECIDED" });
    expect(await db.feeCorrection.count({ where: { feeChargeId } })).toBe(0);
    expect(await db.auditLog.count({ where: { action: "deal.cancel_rejected", entityId: dealId, actorId: f.S.user.id, reason: "Bez důvodu ke stornu" } })).toBe(1);

    // An open deal is not cancelled by support: it is rejected or withdrawn by the parties (A17).
    const kase = await db.case.create({ data: { reference: `CZ-A19-${++n}`, ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "500.00", currency: "CZK" } });
    await dealOnCase(db, kase.id, f.A, f.B);
    const open = await db.deal.findFirstOrThrow({ where: { offer: { caseId: kase.id } } });
    expect(await requestCancellation(f.A.user.id, f.A.org.id, open.id, "dřív", "sandbox")).toEqual({ ok: false, code: "DEAL_NOT_CANCELLABLE" });
  });

  it("a blocked handover is cancelled: the handover cannot finish afterwards and no right activates", async () => {
    const { f } = w;
    const { caseId, dealId } = await agreedDeal();
    const billing = new FakeBillingProvider();
    billing.outage = true;
    expect(await runHandover(f.B.user.id, f.B.org.id, dealId, "sandbox", billing)).toMatchObject({ status: "BLOCKED" });
    const req = await requestCancellation(f.A.user.id, f.A.org.id, dealId, "Agentura nepřevzala", "sandbox");
    if (!req.ok) throw new Error(req.code);
    expect(await decideCancellation(f.S.user.id, req.requestId, { decision: "CANCEL", reason: "Předání selhalo" }, "storno-4", "sandbox")).toMatchObject({ ok: true, status: "APPROVED", feeCorrectionIds: [] });

    billing.outage = false;
    expect(await runHandover(f.B.user.id, f.B.org.id, dealId, "sandbox", billing)).toEqual({ ok: false, code: "DEAL_CLOSED" });
    expect(await db.caseRight.count({ where: { caseId, revokedAt: null, kind: "AGENCY_MANDATE" } })).toBe(0);
    expect(await db.handover.count({ where: { dealId } })).toBe(1);
  });

  it("two payers (schedule v2, 600 + 400): the counterparty's fee waived, the owner's kept → 600 in total", async () => {
    const { f } = w;
    const d1 = { key_environment: { key: "d1", environment: "sandbox" as const } };
    await db.config.update({ where: d1, data: { value: { feeScheduleVersion: { COLLECT: 2, SELL: 1 } } } });
    try {
      const { dealId } = await agreedDeal();
      const charges = await db.feeCharge.findMany({ where: { dealId } });
      expect(sum(charges)).toBe(1000);
      const cp = charges.find((c) => c.payerOrgId === f.B.org.id)!;
      const req = await requestCancellation(f.A.user.id, f.A.org.id, dealId, "Dohodou", "sandbox");
      if (!req.ok) throw new Error(req.code);
      expect(await decideCancellation(f.S.user.id, req.requestId, { decision: "CANCEL", reason: "Agentuře se poplatek odpouští", feeAmounts: { [cp.id]: "0" } }, "storno-5", "sandbox")).toMatchObject({ ok: true });
      const corrections = await db.feeCorrection.findMany({ where: { feeChargeId: { in: charges.map((c) => c.id) } } });
      expect(corrections.map((c) => [c.feeChargeId, Number(c.amount)])).toEqual([[cp.id, -400]]);
      expect(sum(charges) + sum(corrections)).toBe(600);
      expect(await db.feeCharge.count({ where: { dealId } })).toBe(2);
    } finally {
      await db.config.update({ where: d1, data: { value: { feeScheduleVersion: { COLLECT: 1, SELL: 1 } } } });
    }
  });

  it("screens: the owner sees the request form on an agreed deal; support sees the request with each fee; others do not get the queue", async () => {
    const { f } = w;
    const { dealId, feeChargeId } = await agreedDeal();
    expect(await dealPage(f.A.user.id, dealId)).toContain("Požádat o zrušení");
    const req = await requestCancellation(f.A.user.id, f.A.org.id, dealId, "Případ zaplacen", "sandbox");
    if (!req.ok) throw new Error(req.code);

    const html = await storna(f.S.user.id);
    expect(html).toContain(`data-request="${req.requestId}"`);
    expect(html).toContain("Případ zaplacen");
    expect(html).toContain(`name="fee:${feeChargeId}"`);
    await expect(storna(f.A.user.id)).rejects.toMatchObject({ digest: expect.any(String) });

    expect(await decideCancellation(f.S.user.id, req.requestId, { decision: "CANCEL", reason: "Zaplaceno" }, "storno-6", "sandbox")).toMatchObject({ ok: true });
    expect(await storna(f.S.user.id)).not.toContain(req.requestId);
    const after = await dealPage(f.A.user.id, dealId);
    expect(after).toContain("Dohodu zrušila podpora");
    expect(after).not.toContain("Požádat o zrušení");
  });
});
