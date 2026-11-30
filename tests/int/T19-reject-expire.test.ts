import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dealOnCase, dealWorld, type DealWorld } from "./deal-setup";

// MinIO is the outside boundary: an in-memory bucket stands in for it.
const bucket = vi.hoisted(() => new Map<string, { content: Buffer; contentType: string }>());
vi.mock("@/lib/providers/storage", () => ({
  storage: {
    put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }),
    get: async (key: string) => {
      const o = bucket.get(key);
      if (!o) throw Object.assign(new Error("no such key"), { code: "NoSuchKey" });
      return o;
    },
  },
}));
let sessionCookie: string | undefined;
vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { proposeTerms, approveDeal, confirmDeal, rejectDeal, withdrawDeal } = await import("@/lib/services/deals");
const { GET: getDoc } = await import("@/app/api/doc/[id]/route");
const { default: DealPage } = await import("@/app/[locale]/(panel)/panel/dohoda/[id]/page");

async function as(userId: string) {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
}
const download = async (userId: string, id: string) => {
  await as(userId);
  return (await getDoc(new Request(`http://localhost/api/doc/${id}`), { params: Promise.resolve({ id }) })).status;
};
const page = async (userId: string, id: string) => {
  await as(userId);
  return renderToStaticMarkup(await DealPage({ params: Promise.resolve({ locale: "cs", id }), searchParams: Promise.resolve({}) }));
};

let w: DealWorld;

beforeAll(async () => {
  w = await dealWorld(db);
  bucket.set(`cases/${w.caseId}/v1.pdf`, { content: Buffer.from("%PDF-1.4 redigovaná faktura"), contentType: "application/pdf" });
});

// A proposes to B and approves; B holds an accepted U1 grant over doc1 and can download it. B's
// confirmation screen is now the final one: the "old final confirmation" each case replays.
async function awaitingB() {
  const { f, channel } = w;
  const p = await proposeTerms(f.A.user.id, f.A.org.id, channel.B, { price: "250000", packageDocVersionIds: [w.doc1] }, "sandbox");
  if (!p.ok) throw new Error(p.code);
  expect(await approveDeal(f.A.user.id, f.A.org.id, p.versionId, "sandbox")).toEqual({ ok: true, status: "AWAITING_COUNTERPARTY" });
  const grant = await db.accessGrant.create({
    data: {
      offerId: w.offerId,
      granteeOrgId: f.B.org.id,
      purpose: "posouzení",
      scopeDocVersionIds: [w.doc1],
      validUntil: new Date(Date.now() + 2 * 86_400_000),
      ownerApprovedById: f.A.user.id,
      ownerApprovedAt: new Date(),
      granteeAcceptedById: f.B.user.id,
      granteeAcceptedAt: new Date(),
      termsVersion: "test@1",
    },
  });
  expect(await download(f.B.user.id, w.doc1)).toBe(200);
  return { dealId: p.dealId, versionId: p.versionId, grantId: grant.id };
}

// Every way of ending the deal before agreement leaves the same trace.
async function expectClosed(d: { dealId: string; versionId: string; grantId: string }, status: "REJECTED" | "WITHDRAWN" | "EXPIRED") {
  const { f } = w;
  expect(await confirmDeal(f.B.user.id, f.B.org.id, d.versionId, `old-${status}`, "sandbox")).toEqual({ ok: false, code: "DEAL_CLOSED" });
  expect(await approveDeal(f.B.user.id, f.B.org.id, d.versionId, "sandbox", `btn-${status}`)).toEqual({ ok: false, code: "DEAL_CLOSED" });
  expect(await db.deal.findUniqueOrThrow({ where: { id: d.dealId }, select: { status: true, agreedVersionId: true } })).toEqual({ status, agreedVersionId: null });
  expect(await db.feeCharge.count()).toBe(0);
  // No Handover row can exist: the table arrives with A18, and only AGREED deals get one.
  expect((await db.case.findUniqueOrThrow({ where: { id: w.caseId } })).activeDealId).toBeNull();
  expect(await db.accessGrant.findUniqueOrThrow({ where: { id: d.grantId }, select: { revokedAt: true } })).toMatchObject({ revokedAt: expect.any(Date) });
  expect(await download(f.B.user.id, w.doc1)).toBe(403);
  for (const who of [f.A, f.B]) expect(await page(who.user.id, d.dealId)).toContain("Nabídka zanikla");
  expect(await page(f.B.user.id, d.dealId)).not.toContain("Potvrdit a uzavřít dohodu");
  expect(await db.auditLog.count({ where: { action: `deal.${status.toLowerCase()}`, entityId: d.dealId } })).toBe(1);
}

describe("T19 reject, withdraw, expire", () => {
  it("reject (B, the side that did not propose): the deal closes, the pair's U1 is revoked", async () => {
    const d = await awaitingB();
    expect(await rejectDeal(w.f.B.user.id, w.f.B.org.id, d.dealId, "sandbox")).toEqual({ ok: true, status: "REJECTED" });
    expect(await rejectDeal(w.f.B.user.id, w.f.B.org.id, d.dealId, "sandbox")).toEqual({ ok: false, code: "DEAL_CLOSED" });
    await expectClosed(d, "REJECTED");
  });

  it("withdraw: only the proposer (A) may withdraw", async () => {
    const d = await awaitingB();
    expect(await withdrawDeal(w.f.B.user.id, w.f.B.org.id, d.dealId, "sandbox")).toEqual({ ok: false, code: "NOT_PROPOSER" });
    expect(await withdrawDeal(w.f.A.user.id, w.f.A.org.id, d.dealId, "sandbox")).toEqual({ ok: true, status: "WITHDRAWN" });
    await expectClosed(d, "WITHDRAWN");
  });

  it("expire: past expiresAt the deal closes at the next read or confirmation", async () => {
    const d = await awaitingB();
    await db.deal.update({ where: { id: d.dealId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await expectClosed(d, "EXPIRED");
  });

  it("an expired deal closes on a read alone: the U1 grant goes with it", async () => {
    const d = await awaitingB();
    await db.deal.update({ where: { id: d.dealId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await page(w.f.A.user.id, d.dealId)).toContain("Nabídka zanikla");
    expect(await db.deal.findUniqueOrThrow({ where: { id: d.dealId }, select: { status: true } })).toEqual({ status: "EXPIRED" });
    expect(await download(w.f.B.user.id, w.doc1)).toBe(403);
  });

  it("a reject racing the final confirmation: exactly one wins, and a fee exists only if AGREED", async () => {
    const { f } = w;
    for (let i = 0; i < 10; i++) {
      // A fresh case each round: an AGREED round commits its case.
      const kase = await db.case.create({
        data: { reference: `CZ-A17-R${i}`, ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "1000.00", currency: "CZK" },
      });
      const versionId = await dealOnCase(db, kase.id, f.A, f.B);
      const { dealId } = await db.dealVersion.findUniqueOrThrow({ where: { id: versionId }, select: { dealId: true } });
      expect(await approveDeal(f.A.user.id, f.A.org.id, versionId, "sandbox")).toEqual({ ok: true, status: "AWAITING_COUNTERPARTY" });
      const [rej, conf] = await Promise.all([
        // Odd rounds give the confirmation a head start, so both orders of the locks get exercised.
        new Promise((r) => setTimeout(r, i % 2 ? 25 : 0)).then(() => rejectDeal(f.A.user.id, f.A.org.id, dealId, "sandbox")),
        confirmDeal(f.B.user.id, f.B.org.id, versionId, `race-${i}`, "sandbox"),
      ]);
      expect([rej.ok, conf.ok].filter(Boolean)).toHaveLength(1);
      const { status } = await db.deal.findUniqueOrThrow({ where: { id: dealId }, select: { status: true } });
      expect(status).toBe(conf.ok ? "AGREED" : "REJECTED");
      expect(await db.feeCharge.count({ where: { dealId } })).toBe(conf.ok ? 1 : 0);
    }
  });

  it("a worker cannot reject or withdraw, and nothing closes after agreement", async () => {
    const { f } = w;
    const d = await awaitingB();
    expect(await rejectDeal(f.A_w.user.id, f.A.org.id, d.dealId, "sandbox")).toMatchObject({ ok: false });
    expect(await confirmDeal(f.B.user.id, f.B.org.id, d.versionId, "agree", "sandbox")).toMatchObject({ ok: true, status: "AGREED" });
    expect(await rejectDeal(f.B.user.id, f.B.org.id, d.dealId, "sandbox")).toEqual({ ok: false, code: "DEAL_CLOSED" });
    expect(await withdrawDeal(f.A.user.id, f.A.org.id, d.dealId, "sandbox")).toEqual({ ok: false, code: "DEAL_CLOSED" });
    await db.deal.update({ where: { id: d.dealId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await page(f.B.user.id, d.dealId)).not.toContain("Nabídka zanikla");
    expect(await db.deal.findUniqueOrThrow({ where: { id: d.dealId }, select: { status: true } })).toEqual({ status: "AGREED" });
  });
});
