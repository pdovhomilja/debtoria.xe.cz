import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { orgPseudonym } from "@/lib/domain/deal-terms";
import { dealWorld, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { publishOffer, expressInterest, placeBindingOffer } = await import("@/lib/services/offers");
const { proposeTerms, compareProposals, pickProposal, approveDeal, confirmDeal } = await import("@/lib/services/deals");
const { default: ProposalsPage } = await import("@/app/[locale]/(panel)/panel/vymahat/[offerId]/page");
const { default: AgencyListingPage } = await import("@/app/[locale]/agency/listings/[id]/page");
const { default: OwnSellOfferPage } = await import("@/app/[locale]/(panel)/panel/prodat/nabizim/[offerId]/page");

async function signIn(userId: string) {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
}

// Row count of every table: picking must write nothing (no approval, reservation, fee or audit row).
async function tableCounts(): Promise<Record<string, number>> {
  const tables = await db.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  const out: Record<string, number> = {};
  for (const { tablename } of tables) {
    const [row] = await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${tablename}"`);
    out[tablename] = Number(row.n);
  }
  return out;
}

const X_TERMS = { commissionPct: "25", fixedCosts: "3000", scope: "AMICABLE", durationDays: 90 };
const Y_TERMS = { commissionPct: "18", fixedCosts: "1500", scope: "AMICABLE_PLUS_LEGAL", durationDays: 180 };

let w: DealWorld;
let caseId: string;
let offerId: string;
let xDeal: { dealId: string; versionId: string };
let yDeal: { dealId: string; versionId: string };

// Case of A with a COLLECT offer (client instruction, so D4 lets it in); X proposes first, Y later.
beforeAll(async () => {
  w = await dealWorld(db);
  const { f } = w;
  await db.config.create({
    data: { key: "d4", environment: "sandbox", status: "TEST", value: { minManageStage: "LAWSUIT_DRAFTED", allowOnClientInstruction: true, manualAgencyCheck: true } },
  });
  caseId = (
    await db.case.create({
      data: { reference: "CZ-T13-1", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "400000.00", currency: "CZK", manageStage: "ACTIVE" },
      select: { id: true },
    })
  ).id;
  const offer = await publishOffer(f.A.user.id, caseId, "COLLECT", "sandbox", { clientInstruction: true });
  if (!offer.ok) throw new Error(offer.code);
  offerId = offer.offerId;
  const propose = async (who: "X" | "Y", terms: object) => {
    const ch = await expressInterest(f[who].user.id, f[who].org.id, offerId, "sandbox");
    if (!ch.ok) throw new Error(ch.code);
    const p = await proposeTerms(f[who].user.id, f[who].org.id, ch.channelId, terms, "sandbox");
    if (!p.ok) throw new Error(p.code);
    return p;
  };
  xDeal = await propose("X", X_TERMS);
  await new Promise((r) => setTimeout(r, 20)); // Y's proposal is strictly later
  yDeal = await propose("Y", Y_TERMS);
});

describe("T13 owner picks by terms (agency)", () => {
  it("an agency's proposal (fee %, fixed costs, scope, duration) is a Deal with its first DealVersion, 0 FeeCharge", async () => {
    const v = await db.dealVersion.findUniqueOrThrow({ where: { id: yDeal.versionId }, select: { n: true, dealId: true, terms: true } });
    expect(v).toMatchObject({ n: 1, dealId: yDeal.dealId });
    expect((v.terms as { collection: unknown }).collection).toEqual({
      commissionPct: "18.00",
      fixedCosts: { amount: "1500.00", currency: "CZK" },
      scope: "AMICABLE_PLUS_LEGAL",
      durationDays: 180,
    });
    expect(await db.deal.count({ where: { offerId } })).toBe(2);
    expect(await db.feeCharge.count()).toBe(0);
  });

  it("refuses collection terms on a SELL deal and a scope or duration out of range", async () => {
    const { f, channel } = w;
    for (const input of [{ price: "100", scope: "AMICABLE" }, { price: "100", durationDays: 30 }, { commissionPct: "20", scope: "ALL" }, { commissionPct: "20", durationDays: 0 }]) {
      expect(await proposeTerms(f.B.user.id, f.B.org.id, channel.B, input, "sandbox")).toEqual({ ok: false, code: "INVALID_TERMS" });
    }
  });

  it("shows A every proposal with its terms and timestamps, X first, agencies by pseudonym only", async () => {
    const { f } = w;
    const r = await compareProposals(f.A.user.id, f.A.org.id, offerId);
    if (!r.ok) throw new Error(r.code);
    expect(r.proposals.map((p) => p.dealId)).toEqual([xDeal.dealId, yDeal.dealId]);
    const [x, y] = r.proposals;
    expect(x).toMatchObject({ agency: orgPseudonym(f.X.org.id), status: "NEGOTIATING", versionId: xDeal.versionId, n: 1, collection: { commissionPct: "25.00", scope: "AMICABLE", durationDays: 90 } });
    expect(y).toMatchObject({ agency: orgPseudonym(f.Y.org.id), versionId: yDeal.versionId, collection: { commissionPct: "18.00", fixedCosts: { amount: "1500.00", currency: "CZK" } } });
    expect(x.proposedAt.getTime()).toBeLessThan(y.proposedAt.getTime());

    await signIn(f.A.user.id);
    const html = renderToStaticMarkup(await ProposalsPage({ params: Promise.resolve({ locale: "cs", offerId }), searchParams: Promise.resolve({}) }));
    expect(html).toContain(orgPseudonym(f.X.org.id));
    expect(html).toContain(orgPseudonym(f.Y.org.id));
    expect(html).toContain("18\u00a0%");
    expect(html.indexOf(orgPseudonym(f.X.org.id))).toBeLessThan(html.indexOf(orgPseudonym(f.Y.org.id)));
    for (const name of [f.X.org.legalName, f.Y.org.legalName]) expect(html).not.toContain(name);
  });

  it("shows the comparison to no one but the case's firm", async () => {
    const { f } = w;
    for (const who of ["X", "Y", "B"] as const) {
      expect(await compareProposals(f[who].user.id, f[who].org.id, offerId)).toMatchObject({ ok: false });
      expect(await pickProposal(f[who].user.id, f[who].org.id, yDeal.dealId)).toMatchObject({ ok: false });
    }
    expect(await pickProposal(f.A_w.user.id, f.A.org.id, yDeal.dealId)).toMatchObject({ ok: false, code: "FORBIDDEN" });
  });

  it("A picks Y: nothing is written or reserved, both deals stay open", async () => {
    const { f } = w;
    const before = await tableCounts();
    expect(await pickProposal(f.A.user.id, f.A.org.id, yDeal.dealId)).toEqual({ ok: true, dealId: yDeal.dealId, versionId: yDeal.versionId });
    expect(await tableCounts()).toEqual(before);
    expect(await db.deal.findMany({ where: { offerId }, select: { status: true }, orderBy: { createdAt: "asc" } })).toEqual([{ status: "NEGOTIATING" }, { status: "NEGOTIATING" }]);
    expect((await db.case.findUniqueOrThrow({ where: { id: caseId } })).activeDealId).toBeNull();
    expect(await db.feeCharge.count()).toBe(0);
  });

  it("A approves Y's version and Y confirms → the deal is with Y; X's deal is untouched and has no fee", async () => {
    const { f } = w;
    const xBefore = await db.deal.findUniqueOrThrow({ where: { id: xDeal.dealId } });
    expect(await approveDeal(f.A.user.id, f.A.org.id, yDeal.versionId, "sandbox")).toEqual({ ok: true, status: "AWAITING_COUNTERPARTY" });
    expect(await db.feeCharge.count()).toBe(0);
    const agreed = await confirmDeal(f.Y.user.id, f.Y.org.id, yDeal.versionId, "t13-agency", "sandbox");
    expect(agreed).toMatchObject({ ok: true, status: "AGREED", dealId: yDeal.dealId });

    expect((await db.case.findUniqueOrThrow({ where: { id: caseId } })).activeDealId).toBe(yDeal.dealId);
    expect(await db.deal.findUniqueOrThrow({ where: { id: xDeal.dealId } })).toEqual(xBefore);
    expect(await db.approval.count({ where: { dealVersion: { dealId: xDeal.dealId } } })).toBe(0);
    expect(await db.dealVersion.count({ where: { dealId: xDeal.dealId } })).toBe(1);
    expect(await db.feeCharge.count({ where: { dealId: xDeal.dealId } })).toBe(0);
    expect(await db.feeCharge.count({ where: { dealId: yDeal.dealId } })).toBeGreaterThan(0);
    // X can no longer be picked into a deal: the case has its one commitment.
    expect(await pickProposal(f.A.user.id, f.A.org.id, xDeal.dealId)).toEqual({ ok: false, code: "CASE_COMMITTED" });
  });
});

describe("T13 agency pages", () => {
  it("shows agency X the COLLECT offer with its current proposal and the proposal form", async () => {
    const { f } = w;
    await signIn(f.X.user.id);
    const html = renderToStaticMarkup(await AgencyListingPage({ params: Promise.resolve({ locale: "cs", id: offerId }), searchParams: Promise.resolve({}) }));
    expect(html).toContain("25\u00a0%");
    expect(html).toMatch(/name="commissionPct"/);
    expect(html).toMatch(/name="durationDays"/);
  });

  it("hides the old bid form on a listing of a new (non-legacy) case, keeps it for a legacy one", async () => {
    const { f } = w;
    const agency = await db.agency.findUniqueOrThrow({ where: { organizationId: f.X.org.id } });
    await db.agencyJurisdiction.create({ data: { agencyId: agency.id, countryCode: "CZ", specialties: [], languages: [] } });
    const listingOn = async (origin: "MANUAL" | "LEGACY", ref: string) => {
      const c = await db.case.create({
        data: { reference: ref, ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "1000.00", currency: "CZK", origin },
        select: { id: true },
      });
      return (await db.caseListing.create({ data: { caseId: c.id, status: "open", closesAt: new Date(Date.now() + 86_400_000) }, select: { id: true } })).id;
    };
    await signIn(f.X.user.id);
    const render = async (id: string) => renderToStaticMarkup(await AgencyListingPage({ params: Promise.resolve({ locale: "cs", id }), searchParams: Promise.resolve({}) }));
    expect(await render(await listingOn("MANUAL", "CZ-T13-NEW"))).not.toMatch(/name="successFeePct"/);
    expect(await render(await listingOn("LEGACY", "CZ-T13-OLD"))).toMatch(/name="successFeePct"/);
  });
});

// D02: buyers' binding purchase offers on the SELL offer of the deal world (F1 of A). B offers first,
// C later with a better price; A picks C.
describe("T13 owner picks by price (buyers)", () => {
  let bOffer: { dealId: string; versionId: string };
  let cOffer: { dealId: string; versionId: string };

  beforeAll(async () => {
    const { f, offerId: sellOfferId } = w;
    const place = async (who: "B" | "C", price: string) => {
      const r = await placeBindingOffer(f[who].user.id, f[who].org.id, sellOfferId, { price }, "sandbox");
      if (!r.ok) throw new Error(r.code);
      return r;
    };
    bOffer = await place("B", "250000");
    await new Promise((r) => setTimeout(r, 20)); // C's offer is strictly later
    cOffer = await place("C", "280000");
  });

  it("shows A both binding offers with their prices, B first, buyers by pseudonym only, 0 FeeCharge", async () => {
    const { f } = w;
    const r = await compareProposals(f.A.user.id, f.A.org.id, w.offerId);
    if (!r.ok) throw new Error(r.code);
    expect(r.type).toBe("SELL");
    expect(r.proposals.map((p) => [p.dealId, p.price])).toEqual([
      [bOffer.dealId, { amount: "250000.00", currency: "CZK" }],
      [cOffer.dealId, { amount: "280000.00", currency: "CZK" }],
    ]);
    expect(await db.feeCharge.count({ where: { dealId: { in: [bOffer.dealId, cOffer.dealId] } } })).toBe(0);

    await signIn(f.A.user.id);
    const html = renderToStaticMarkup(await OwnSellOfferPage({ params: Promise.resolve({ locale: "cs", offerId: w.offerId }), searchParams: Promise.resolve({}) }));
    expect(html.indexOf(orgPseudonym(f.B.org.id))).toBeGreaterThan(-1);
    expect(html.indexOf(orgPseudonym(f.B.org.id))).toBeLessThan(html.indexOf(orgPseudonym(f.C.org.id)));
    expect(html.replace(/\s/g, " ")).toMatch(/280 000,00/);
    expect(html).toContain(`/cs/panel/dohoda/${cOffer.dealId}`);
    for (const name of [f.B.org.legalName, f.C.org.legalName]) expect(html).not.toContain(name);
  });

  it("A picks C and agrees with C: the deal is with C, B's deal has no approval and no fee", async () => {
    const { f } = w;
    const before = await tableCounts();
    expect(await pickProposal(f.A.user.id, f.A.org.id, cOffer.dealId)).toEqual({ ok: true, dealId: cOffer.dealId, versionId: cOffer.versionId });
    expect(await tableCounts()).toEqual(before);

    expect(await approveDeal(f.A.user.id, f.A.org.id, cOffer.versionId, "sandbox")).toEqual({ ok: true, status: "AWAITING_COUNTERPARTY" });
    expect(await db.feeCharge.count({ where: { dealId: { in: [bOffer.dealId, cOffer.dealId] } } })).toBe(0);
    expect(await confirmDeal(f.C.user.id, f.C.org.id, cOffer.versionId, "t13-buyer", "sandbox")).toMatchObject({ ok: true, status: "AGREED", dealId: cOffer.dealId });

    expect((await db.case.findUniqueOrThrow({ where: { id: w.caseId } })).activeDealId).toBe(cOffer.dealId);
    expect(await db.approval.count({ where: { dealVersion: { dealId: bOffer.dealId } } })).toBe(0);
    expect(await db.feeCharge.count({ where: { dealId: bOffer.dealId } })).toBe(0);
    expect(await db.feeCharge.count({ where: { dealId: cOffer.dealId } })).toBeGreaterThan(0);
  });
});
