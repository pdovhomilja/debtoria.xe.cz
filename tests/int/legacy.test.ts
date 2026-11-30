import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { renderToStaticMarkup } from "react-dom/server";
import { FakeBillingProvider } from "@/lib/providers/fakes/billing";
import { dealOnCase, dealWorld, type DealWorld } from "./deal-setup";

// C04: commission on recovered money and the admin award are retired. CommissionLedger and PricingRule
// stay read-only for the legacy demo cases.
vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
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
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { proposeTerms, approveDeal, confirmDeal } = await import("@/lib/services/deals");
const { runHandover } = await import("@/lib/services/handover");
const { recordPayment } = await import("@/lib/services/debtor-payments");
const { awardCase } = await import("@/lib/services/marketplace");
const { default: AdminCasePage } = await import("@/app/[locale]/admin/cases/[id]/page");
const { default: AdminPaymentsPage } = await import("@/app/[locale]/admin/payments/page");
const { default: AdminConfigPage } = await import("@/app/[locale]/admin/config/page");
const { default: CardPage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/page");

const signIn = async (userId: string) => {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
};
const page = async (Page: (p: never) => Promise<React.ReactElement>, params: Record<string, string>) =>
  renderToStaticMarkup(await Page({ params: Promise.resolve({ locale: "cs", ...params }), searchParams: Promise.resolve({}) } as never));

let w: DealWorld;
let adminId: string;

beforeAll(async () => {
  w = await dealWorld(db);
  await db.config.create({
    data: { key: "d2", environment: "sandbox", status: "TEST", value: { bindingMoment: "SECOND_APPROVAL", feePaidBeforeU3: false, purchasePriceBeforeU3: true, contractSignature: "SANDBOX_QES", completionVerifiedBy: "SUPPORT" } },
  });
  adminId = (await db.user.create({ data: { email: "admin-c04@example.com", role: "ADMIN", locale: "CS", mfaEnabled: true } })).id;
});

describe("C04 commission and admin award retired", () => {
  it("a full COLLECT deal, handover and a recorded payment of the whole claim write no CommissionLedger row", async () => {
    const { f } = w;
    const caseId = (
      await db.case.create({
        data: { reference: "CZ-C04-1", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "5000.00", currency: "CZK", manageStage: "LAWSUIT_DRAFTED" },
        select: { id: true },
      })
    ).id;
    await dealOnCase(db, caseId, f.A, f.X);
    const ch = await db.channel.findFirstOrThrow({ where: { offer: { caseId }, counterpartyOrgId: f.X.org.id } });
    const p = await proposeTerms(f.A.user.id, f.A.org.id, ch.id, { commissionPct: "20" }, "sandbox");
    if (!p.ok) throw new Error(p.code);
    expect(await approveDeal(f.A.user.id, f.A.org.id, p.versionId, "sandbox")).toMatchObject({ ok: true });
    const agreed = await confirmDeal(f.X.user.id, f.X.org.id, p.versionId, "c04-agree", "sandbox");
    if (!agreed.ok) throw new Error(agreed.code);
    const h = await runHandover(f.X.user.id, f.X.org.id, agreed.dealId, "sandbox", new FakeBillingProvider());
    expect(h, JSON.stringify(h)).toMatchObject({ ok: true, status: "DONE" });

    // The agency records the debtor's payment of the whole claim under its mandate.
    expect(await recordPayment(f.X.user.id, caseId, { paidOn: "2026-11-30", amount: "5000.00", externalRef: "VS-C04" }, "sandbox")).toMatchObject({ ok: true });

    expect(await db.commissionLedger.count()).toBe(0);
    expect(await db.pricingRule.count()).toBe(0);
  });

  it("the admin award is refused on a non-legacy case before anything is written", async () => {
    const { f } = w;
    const kase = await db.case.create({
      data: { reference: "CZ-C04-2", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "800.00", currency: "CZK", status: "BIDDING_CLOSED" },
    });
    const listing = await db.caseListing.create({ data: { caseId: kase.id, closesAt: new Date(), status: "closed" } });
    const agency = await db.agency.findUniqueOrThrow({ where: { organizationId: f.X.org.id } });
    const bid = await db.bid.create({ data: { listingId: listing.id, agencyId: agency.id, successFeePct: "20.00", scope: "amicable" } });

    await expect(awardCase({ caseId: kase.id, bidId: bid.id, adminId })).rejects.toThrow("ADMIN_AWARD_RETIRED");
    expect(await db.award.count({ where: { caseId: kase.id } })).toBe(0);
    expect(await db.generatedDocument.count({ where: { caseId: kase.id } })).toBe(0);
    expect((await db.case.findUniqueOrThrow({ where: { id: kase.id } })).status).toBe("BIDDING_CLOSED");
  });

  describe("legacy demo cases still render, read-only", () => {
    let settledId: string;
    let recoveredId: string;

    beforeAll(async () => {
      const { f } = w;
      const legacy = { ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ" as const, language: "CS" as const, currency: "CZK", origin: "LEGACY" as const, manageStage: "LEGACY" as const };
      settledId = (await db.case.create({ data: { ...legacy, reference: "CZ-C04-L1", amount: "12345.00", status: "SETTLED", collectionStatus: "SETTLED" } })).id;
      await db.commissionLedger.create({
        data: { caseId: settledId, grossRecovered: "12345.00", agencyFee: "2469.00", platformFee: "617.25", creditorPayout: "9258.75" },
      });
      recoveredId = (await db.case.create({ data: { ...legacy, reference: "CZ-C04-L2", amount: "700.00", status: "RECOVERED", collectionStatus: "RECOVERED" } })).id;
      await db.pricingRule.create({ data: { countryCode: "CZ", minAmount: "0.00", platformPct: "25.00" } });
    });

    it("the admin case page shows a legacy case's commission figures and offers no settlement", async () => {
      await signIn(adminId);
      const settled = (await page(AdminCasePage, { id: settledId })).replace(/\s/g, " ");
      expect(settled).toContain("CZ-C04-L1");
      expect(settled).toContain("617,25");
      expect(settled).toContain("9 258,75");
      const recovered = await page(AdminCasePage, { id: recoveredId });
      expect(recovered).toContain("CZ-C04-L2");
      expect(recovered).not.toContain("Vyúčtovat");
    });

    it("the admin payments page lists the legacy ledger and offers no settlement", async () => {
      await signIn(adminId);
      const html = (await page(AdminPaymentsPage, {})).replace(/\s/g, " ");
      expect(html).toContain("CZ-C04-L1");
      expect(html).toContain("617,25");
      expect(html).not.toContain("Vyúčtovat");
    });

    it("the admin config page lists the legacy pricing rules without a form to add or deactivate them", async () => {
      await signIn(adminId);
      const html = await page(AdminConfigPage, {});
      expect(html).toContain("25.00%");
      expect(html).not.toContain("<form");
    });

    it("the owner's case card opens a legacy case", async () => {
      await signIn(w.f.A.user.id);
      expect(await page(CardPage, { id: settledId })).toContain("CZ-C04-L1");
    });
  });
});
