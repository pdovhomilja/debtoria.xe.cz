import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { orgPseudonym } from "@/lib/domain/deal-terms";
import { grantU1 } from "./channel-setup";
import { dealWorld, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { proposeTerms, approveDeal, readConfirmation } = await import("@/lib/services/deals");
const { sendFree, sendStructured, moderateMessage } = await import("@/lib/services/channels");
const { expressInterest } = await import("@/lib/services/offers");
const { default: DealPage } = await import("@/app/[locale]/(panel)/panel/dohoda/[id]/page");
const page = async (userId: string, id: string) => {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000) } })).id;
  return renderToStaticMarkup(await DealPage({ params: Promise.resolve({ locale: "cs", id }), searchParams: Promise.resolve({}) }));
};

let w: DealWorld;
let dealId: string;
let v1: string;

beforeAll(async () => {
  w = await dealWorld(db);
  const { f, channel } = w;
  const p = await proposeTerms(f.A.user.id, f.A.org.id, channel.B, { price: "250000", packageDocVersionIds: [w.doc1] }, "sandbox");
  if (!p.ok) throw new Error(p.code);
  dealId = p.dealId;
  v1 = p.versionId;
  expect(p.n).toBe(1);
});

describe("T14 one approval / chat consent is not agreement", () => {
  it("shows B only A's pseudonym before A approves, even with U1 in force (no legal name before U2)", async () => {
    const { f } = w;
    await grantU1(db, w, f.B.org.id);
    const r = await readConfirmation(f.B.user.id, f.B.org.id, dealId, "sandbox");
    expect(r.ok && r.screen.counterparty).toEqual({ pseudonym: orgPseudonym(f.A.org.id) });
    expect(await page(f.B.user.id, dealId)).not.toContain("Firma A s.r.o.");
  });

  it("moves the deal to AWAITING_COUNTERPARTY on A's approval of V1, audited with the version", async () => {
    const { f } = w;
    expect(await approveDeal(f.A.user.id, f.A.org.id, v1, "sandbox")).toEqual({ ok: true, status: "AWAITING_COUNTERPARTY" });
    // A second click by the same side changes nothing.
    expect(await approveDeal(f.A.user.id, f.A.org.id, v1, "sandbox")).toEqual({ ok: true, status: "AWAITING_COUNTERPARTY" });
    expect(await db.approval.findMany({ where: { dealVersionId: v1 }, select: { side: true, userId: true, orgId: true } })).toEqual([
      { side: "OWNER", userId: f.A.user.id, orgId: f.A.org.id },
    ]);
    const audit = await db.auditLog.findMany({ where: { action: "deal.approve", dealVersionId: v1 } });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorId: f.A.user.id, actingForOrgId: f.A.org.id, identityVerificationId: expect.any(String), representationId: expect.any(String) });
  });

  it("keeps it AWAITING_COUNTERPARTY when B writes 'souhlasím', sends ACCEPT and clicks Mám zájem: 0 FeeCharge, no CaseRight", async () => {
    const { f, channel } = w;
    const free = await sendFree(f.B.user.id, f.B.org.id, channel.B, { body: "souhlasím" }, "sandbox");
    if (!free.ok) throw new Error(free.code);
    expect(await moderateMessage(f.S.user.id, free.messageId, "APPROVED", "sandbox")).toEqual({ ok: true });
    expect(await sendStructured(f.B.user.id, f.B.org.id, channel.B, { type: "ACCEPT" }, "sandbox")).toMatchObject({ ok: true });
    expect(await expressInterest(f.B.user.id, f.B.org.id, w.offerId, "sandbox")).toEqual({ ok: true, channelId: channel.B });

    expect(await db.deal.findUniqueOrThrow({ where: { id: dealId }, select: { status: true, agreedVersionId: true } })).toEqual({
      status: "AWAITING_COUNTERPARTY",
      agreedVersionId: null,
    });
    expect(await db.feeCharge.count()).toBe(0);
    expect(await db.caseRight.count({ where: { caseId: w.caseId } })).toBe(0);
    expect((await db.case.findUniqueOrThrow({ where: { id: w.caseId } })).activeDealId).toBeNull();
  });

  it("returns B every field of the confirmation screen, with the exact fee and that this click would complete the deal", async () => {
    const { f } = w;
    const r = await readConfirmation(f.B.user.id, f.B.org.id, dealId, "sandbox");
    if (!r.ok) throw new Error(r.code);
    expect(r.screen).toEqual({
      dealId,
      channelId: w.channel.B,
      status: "AWAITING_COUNTERPARTY",
      version: { id: v1, n: 1, termsHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
      side: "COUNTERPARTY",
      type: "SELL",
      case: { reference: "CZ-A12-F1", balance: "400000.00", currency: "CZK" },
      counterparty: { pseudonym: orgPseudonym(f.A.org.id), legalName: "Firma A s.r.o." },
      price: { amount: "250000.00", currency: "CZK" },
      collection: null,
      package: [{ id: w.doc1, docType: "INVOICE", version: 1 }],
      conditions: ["PACKAGE_HANDED_OVER", "ASSIGNMENT_SIGNED", "PURCHASE_PRICE_CONFIRMED", "COMPLETION_VERIFIED"],
      documents: [],
      payers: [{ side: "OWNER", mine: false, amount: "1000.00", currency: "CZK" }],
      approved: { mine: false, theirs: true },
      completesDeal: true,
      stale: false,
    });
    const a = await readConfirmation(f.A.user.id, f.A.org.id, dealId, "sandbox");
    expect(a).toMatchObject({
      ok: true,
      screen: { side: "OWNER", approved: { mine: true, theirs: false }, completesDeal: false },
    });
    // A's approval is not the final one: A does not see B's legal name.
    expect(a.ok && a.screen.counterparty).toEqual({ pseudonym: orgPseudonym(f.B.org.id) });
    // An owner of B without verified identity cannot make the final approval: pseudonym only.
    await db.membership.create({ data: { userId: f.B_unverified.user.id, organizationId: f.B.org.id, role: "OWNER" } });
    const u = await readConfirmation(f.B_unverified.user.id, f.B.org.id, dealId, "sandbox");
    expect(u.ok && u.screen.counterparty).toEqual({ pseudonym: orgPseudonym(f.A.org.id) });
  });

  it("renders the same screen for B on /panel/dohoda/[id], saying that B's click completes the deal", async () => {
    const html = await page(w.f.B.user.id, dealId);
    for (const s of ["CZ-A12-F1", "400\u00a0000,00\u00a0Kč", "250\u00a0000,00\u00a0Kč", "1\u00a0000,00\u00a0Kč", orgPseudonym(w.f.A.org.id), "Firma A s.r.o.", "INVOICE v1", "Podpis smlouvy o postoupení", 'data-completes="yes"', `value="${v1}"`]) {
      expect(html).toContain(s);
    }
    await expect(page(w.f.Z.user.id, dealId)).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
  });

  it("shows only the pseudonym when Config.d3.revealPartiesAt is NEVER", async () => {
    const { f } = w;
    await db.config.update({
      where: { key_environment: { key: "d3", environment: "sandbox" } },
      data: { value: { u1MaxDays: 14, revealPartiesAt: "NEVER", handoverPackage: "LISTED_DOCS_ONLY" } },
    });
    const r = await readConfirmation(f.B.user.id, f.B.org.id, dealId, "sandbox");
    expect(r.ok && r.screen.counterparty).toEqual({ pseudonym: orgPseudonym(f.A.org.id) });
    await db.config.update({
      where: { key_environment: { key: "d3", environment: "sandbox" } },
      data: { value: { u1MaxDays: 14, revealPartiesAt: "U2_CONFIRMATION", handoverPackage: "LISTED_DOCS_ONLY" } },
    });
  });

  it("leaves B's final click to A16: refused, nothing agreed or charged", async () => {
    const { f } = w;
    expect(await approveDeal(f.B.user.id, f.B.org.id, v1, "sandbox")).toEqual({ ok: false, code: "NOT_IMPLEMENTED" });
    expect(await db.approval.count({ where: { dealVersionId: v1 } })).toBe(1);
    expect(await db.feeCharge.count()).toBe(0);
  });

  it("refuses Z (no case data), C on B's deal, the worker A-w, and an anonymous caller", async () => {
    const { f, channel } = w;
    expect(await readConfirmation(f.Z.user.id, f.Z.org.id, dealId, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await approveDeal(f.Z.user.id, f.Z.org.id, v1, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await readConfirmation(f.C.user.id, f.C.org.id, dealId, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await approveDeal(f.C.user.id, f.C.org.id, v1, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await proposeTerms(f.Z.user.id, f.Z.org.id, channel.B, { price: "1" }, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await approveDeal(f.A_w.user.id, f.A.org.id, v1, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await proposeTerms(f.A_w.user.id, f.A.org.id, channel.B, { price: "1" }, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await approveDeal(null, f.A.org.id, v1, "sandbox")).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await db.approval.count({ where: { dealVersionId: v1 } })).toBe(1);
  });

  it("refuses terms that do not fit the deal type or name a document of another case", async () => {
    const { f, channel } = w;
    const other = await db.case.create({
      data: { reference: "CZ-A15-OTHER", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "1.00", currency: "CZK" },
    });
    const foreign = await db.documentVersion.create({
      data: { caseId: other.id, docType: "INVOICE", version: 1, authorUserId: f.A.user.id, authorRole: "OWNER", purpose: "t", visibility: "OWNER_ONLY", origin: "UPLOADED", objectKey: "k", sha256: "0".repeat(64) },
    });
    for (const input of [{ commissionPct: "20" }, {}, { price: "-5" }, { price: "100", packageDocVersionIds: [foreign.id] }, { price: "100", extra: 1 }]) {
      expect(await proposeTerms(f.A.user.id, f.A.org.id, channel.B, input, "sandbox")).toEqual({ ok: false, code: "INVALID_TERMS" });
    }
    expect((await db.deal.findUniqueOrThrow({ where: { id: dealId } })).currentVersionId).toBe(v1);
  });
});
