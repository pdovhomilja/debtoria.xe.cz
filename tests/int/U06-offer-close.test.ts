import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { renderToStaticMarkup } from "react-dom/server";
import { FakeBillingProvider } from "@/lib/providers/fakes/billing";
import { orgPseudonym } from "@/lib/domain/deal-terms";
import { dealOnCase, dealWorld, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
// MinIO is the outside boundary: an in-memory bucket stands in for it (the mandate contract).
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

const { proposeTerms, approveDeal } = await import("@/lib/services/deals");
const { listOffers, expressInterest } = await import("@/lib/services/offers");
const { sendStructured } = await import("@/lib/services/channels");
const { readBalance } = await import("@/lib/services/debtor-payments");
const { runHandover } = await import("@/lib/services/handover");
const { default: DealPage } = await import("@/app/[locale]/(panel)/panel/dohoda/[id]/page");
const { default: FeedPage } = await import("@/app/[locale]/agency/feed/page");
const { default: ListingPage } = await import("@/app/[locale]/agency/listings/[id]/page");
const { default: OwnOfferPage } = await import("@/app/[locale]/(panel)/panel/prodat/nabizim/[offerId]/page");

const D2 = { bindingMoment: "SECOND_APPROVAL", feePaidBeforeU3: false, purchasePriceBeforeU3: true, contractSignature: "SANDBOX_QES", completionVerifiedBy: "SUPPORT" };
const QUESTION = { type: "QUESTION", values: { question: "PARTIAL_PAYMENTS" } };

// The page is called only after the session row exists (cookies are read inside the page).
const html = async (userId: string, page: () => Promise<React.ReactElement>) => {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
  return renderToStaticMarkup(await page()).replace(/\s/g, " ");
};
const dealPage = (userId: string, id: string) => html(userId, () => DealPage({ params: Promise.resolve({ locale: "cs", id }), searchParams: Promise.resolve({}) } as never));
const listingPage = (userId: string, id: string) => html(userId, () => ListingPage({ params: Promise.resolve({ locale: "cs", id }), searchParams: Promise.resolve({}) } as never));
const field = (page: string, key: string) => page.match(new RegExp(`data-field="${key}"[\\s\\S]*?</dd>`))?.[0] ?? "";

let w: DealWorld;
let n = 0;
let sellDealId: string;
let collect: { caseId: string; offerId: string; dealId: string; versionId: string; yChannel: string };

beforeAll(async () => {
  w = await dealWorld(db);
  const { f, caseId, channel } = w;
  await db.config.create({ data: { key: "d2", environment: "sandbox", status: "TEST", value: D2 } });
  await db.caseRight.create({ data: { caseId, orgId: f.A.org.id, kind: "OWNER" } });
  // Contractual interest and the § 3 costs: the card's total is more than the principal.
  await db.case.update({
    where: { id: caseId },
    data: { dueDate: new Date("2025-01-01"), interestMode: "CONTRACTUAL", interestRatePct: "10", interestSource: "smlouva čl. 4", recoveryCosts: true },
  });

  // SELL: A agrees the published F1 offer with buyer B; C and X were interested too.
  const p = await proposeTerms(f.A.user.id, f.A.org.id, channel.B, { price: "250000" }, "sandbox");
  if (!p.ok) throw new Error(p.code);
  sellDealId = p.dealId;
  expect(await approveDeal(f.A.user.id, f.A.org.id, p.versionId, "sandbox")).toMatchObject({ ok: true });
  expect(await approveDeal(f.B.user.id, f.B.org.id, p.versionId, "sandbox", `u06-${++n}`)).toMatchObject({ ok: true, status: "AGREED" });

  // COLLECT: agencies X and Y both propose on a second case of A; A agrees with X.
  const kase = await db.case.create({
    data: { reference: "CZ-U06-2", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "5000.00", currency: "CZK", manageStage: "LAWSUIT_DRAFTED" },
    select: { id: true },
  });
  await db.caseRight.create({ data: { caseId: kase.id, orgId: f.A.org.id, kind: "OWNER" } });
  const first = await dealOnCase(db, kase.id, f.A, f.X);
  const d = await db.dealVersion.findUniqueOrThrow({ where: { id: first }, select: { deal: { select: { id: true, offerId: true } } } });
  const y = await expressInterest(f.Y.user.id, f.Y.org.id, d.deal.offerId, "sandbox");
  if (!y.ok) throw new Error(y.code);
  expect(await proposeTerms(f.Y.user.id, f.Y.org.id, y.channelId, { commissionPct: "15" }, "sandbox")).toMatchObject({ ok: true });
  const xChannel = await db.channel.findUniqueOrThrow({ where: { offerId_counterpartyOrgId: { offerId: d.deal.offerId, counterpartyOrgId: f.X.org.id } } });
  const v = await proposeTerms(f.A.user.id, f.A.org.id, xChannel.id, { commissionPct: "20" }, "sandbox");
  if (!v.ok) throw new Error(v.code);
  expect(await approveDeal(f.A.user.id, f.A.org.id, v.versionId, "sandbox")).toMatchObject({ ok: true });
  collect = { caseId: kase.id, offerId: d.deal.offerId, dealId: d.deal.id, versionId: v.versionId, yChannel: y.channelId };
});

describe("U06 offers close at agreement", () => {
  it("after AGREED the SELL offer leaves every buyer's feed; another buyer's proposal and messages are refused", async () => {
    const { f, channel, offerId } = w;
    for (const who of ["C", "B"] as const) {
      const feed = await listOffers(f[who].user.id, f[who].org.id, "SELL", "sandbox");
      expect(feed.ok && feed.offers.map((o) => o.id)).not.toContain(offerId);
    }
    expect(await proposeTerms(f.C.user.id, f.C.org.id, channel.C, { price: "300000" }, "sandbox")).toEqual({ ok: false, code: "OFFER_CLOSED" });
    expect(await proposeTerms(f.A.user.id, f.A.org.id, channel.C, { price: "300000" }, "sandbox")).toEqual({ ok: false, code: "OFFER_CLOSED" });
    expect(await sendStructured(f.C.user.id, f.C.org.id, channel.C, QUESTION, "sandbox")).toEqual({ ok: false, code: "CHANNEL_CLOSED" });
    expect(await sendStructured(f.A.user.id, f.A.org.id, channel.X, QUESTION, "sandbox")).toEqual({ ok: false, code: "CHANNEL_CLOSED" });
    // The winning pair keeps its channel.
    expect(await sendStructured(f.B.user.id, f.B.org.id, channel.B, QUESTION, "sandbox")).toMatchObject({ ok: true });
    // The owner still opens its own (now closed) offer with the winning deal.
    const own = await html(f.A.user.id, () => OwnOfferPage({ params: Promise.resolve({ locale: "cs", offerId }), searchParams: Promise.resolve({}) } as never));
    expect(own).toContain(`data-deal-id="${sellDealId}"`);
  });

  it("deal and offer screens show principal + interest + costs, equal to the case card's total", async () => {
    const { f, caseId, offerId } = w;
    const card = await readBalance(f.A.user.id, caseId);
    if (!card.ok) throw new Error(card.code);
    expect(Number(card.value.interest) + Number(card.value.lateInterest)).toBeGreaterThan(0);
    expect(Number(card.value.costs)).toBeGreaterThan(0);
    const total = Number(card.value.total).toLocaleString("cs-CZ", { minimumFractionDigits: 2 }).replace(/\s/g, " ");
    for (const userId of [f.A.user.id, f.B.user.id]) {
      const page = await dealPage(userId, sellDealId);
      expect(field(page, "balanceTotal")).toContain(total);
      expect(field(page, "balancePrincipal")).toContain("400 000,00");
    }
    const own = await html(f.A.user.id, () => OwnOfferPage({ params: Promise.resolve({ locale: "cs", offerId }), searchParams: Promise.resolve({}) } as never));
    expect(field(own, "balanceTotal")).toContain(total);
  });

  it("after AGREED the COLLECT offer leaves the agency feed; the losing agency cannot propose, the winner keeps its page", async () => {
    const { f } = w;
    expect(await approveDeal(f.X.user.id, f.X.org.id, collect.versionId, "sandbox", `u06-${++n}`)).toMatchObject({ ok: true, status: "AGREED" });
    const feed = await html(f.Y.user.id, () => FeedPage({ params: Promise.resolve({ locale: "cs" }) } as never));
    expect(feed).not.toContain(`data-offer-id="${collect.offerId}"`);
    expect(feed).not.toContain(`/cs/agency/listings/${collect.offerId}`);
    expect(await proposeTerms(f.Y.user.id, f.Y.org.id, collect.yChannel, { commissionPct: "10" }, "sandbox")).toEqual({ ok: false, code: "OFFER_CLOSED" });
    await expect(listingPage(f.Y.user.id, collect.offerId)).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
    expect(await listingPage(f.X.user.id, collect.offerId)).toContain("Sjednáno");
  });

  it("identity: pseudonym on the deal before U3, legal names on both sides after it", async () => {
    const { f } = w;
    const before = await dealPage(f.A.user.id, collect.dealId);
    expect(field(before, "counterparty")).toContain(orgPseudonym(f.X.org.id));
    expect(before).not.toContain(f.X.org.legalName);
    expect(await listingPage(f.X.user.id, collect.offerId)).not.toContain(`data-field="counterparty"`);

    expect(await runHandover(f.A.user.id, f.A.org.id, collect.dealId, "sandbox", new FakeBillingProvider())).toMatchObject({ ok: true, status: "DONE" });
    const after = await dealPage(f.A.user.id, collect.dealId);
    expect(field(after, "counterparty")).toContain(f.X.org.legalName);
    expect(field(await listingPage(f.X.user.id, collect.offerId), "counterparty")).toContain(f.A.org.legalName);
  });
});
