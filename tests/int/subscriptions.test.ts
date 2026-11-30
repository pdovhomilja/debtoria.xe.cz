import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { FakeBillingProvider } from "@/lib/providers/fakes/billing";
import { seedPriceList } from "@/prisma/price-list";
import { createFixtures, type Fixtures } from "./fixtures";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { startTrial, checkout } = await import("@/lib/services/subscriptions");
const { default: TariffPage } = await import("@/app/[locale]/(panel)/panel/tarif/page");

async function renderTariff(userId: string, searchParams: Record<string, string> = {}): Promise<string> {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
  const html = renderToStaticMarkup(await TariffPage({ params: Promise.resolve({ locale: "cs" }), searchParams: Promise.resolve(searchParams) }));
  return html.replace(/\s/g, " ");
}

const DAY = 86_400_000;
let f: Fixtures;

beforeAll(async () => {
  f = await createFixtures(db);
  await db.config.create({ data: { key: "d6", environment: "sandbox", status: "TEST", value: { graceDays: 7 } } });
  await seedPriceList(db);
});

describe("plan picker, trial and sandbox checkout (B02)", () => {
  it("lists the six plans from the Plan rows, FREE first, ENTERPRISE 'na dotaz', TEST rows labelled ZKUŠEBNÍ; a firm with no subscription is on FREE", async () => {
    const html = await renderTariff(f.A.user.id);
    const order = ["Free", "Start", "Business", "Pro", "Scale", "Enterprise"].map((n) => html.indexOf(`>${n}<`));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain("1 490,00 Kč");
    expect(html).toContain("na dotaz");
    expect(html).toContain("ZKUŠEBNÍ");
    expect(html).toContain("Aktuální tarif: Free");
    expect(html).toContain("0 / 1");

    const yearly = await renderTariff(f.A.user.id, { period: "YEAR" });
    expect(yearly).toContain("14 900,00 Kč"); // annual = 10 × monthly
  });

  it("starts a 14-day trial once; the trial plan's limit applies at once", async () => {
    const before = Date.now();
    expect(await startTrial(f.A.user.id, f.A.org.id, "START", "MONTH", "sandbox")).toEqual({ ok: true });
    const sub = await db.subscription.findUniqueOrThrow({ where: { orgId: f.A.org.id } });
    expect(sub).toMatchObject({ planCode: "START", period: "MONTH", status: "TRIALING" });
    expect(sub.trialEndsAt!.getTime() - before).toBeGreaterThanOrEqual(14 * DAY);
    expect(sub.trialEndsAt!.getTime() - before).toBeLessThan(14 * DAY + 60_000);
    expect(sub.currentPeriodEnd).toEqual(sub.trialEndsAt);
    expect(await db.auditLog.count({ where: { action: "subscription.trial", entityId: f.A.org.id } })).toBe(1);

    const html = await renderTariff(f.A.user.id);
    expect(html).toContain("Aktuální tarif: Start");
    expect(html).toContain("0 / 5");

    expect(await startTrial(f.A.user.id, f.A.org.id, "BUSINESS", "MONTH", "sandbox")).toEqual({ ok: false, code: "TRIAL_USED" });
  });

  it("pays a plan through the fake billing checkout: ACTIVE for a year, the price of the chosen period", async () => {
    const billing = new FakeBillingProvider();
    const before = Date.now();
    expect(await checkout(f.A.user.id, f.A.org.id, "BUSINESS", "YEAR", "sandbox", billing)).toEqual({ ok: true });
    expect(billing.checkouts).toEqual([expect.objectContaining({ orgId: f.A.org.id, planCode: "BUSINESS", period: "YEAR", amount: "24900.00", currency: "CZK" })]);
    const sub = await db.subscription.findUniqueOrThrow({ where: { orgId: f.A.org.id } });
    expect(sub).toMatchObject({ planCode: "BUSINESS", period: "YEAR", status: "ACTIVE", providerRef: expect.stringMatching(/^fake-sub-/) });
    expect(sub.currentPeriodEnd.getTime() - before).toBeGreaterThanOrEqual(365 * DAY);
    expect(sub.currentPeriodEnd.getTime() - before).toBeLessThan(366 * DAY + 60_000);
    expect(await db.auditLog.count({ where: { action: "subscription.checkout", entityId: f.A.org.id } })).toBe(1);
    expect(await db.feeCharge.count()).toBe(0);
  });

  it("a read-only firm that pays is active again", async () => {
    await db.subscription.create({ data: { orgId: f.B.org.id, planCode: "START", period: "MONTH", status: "ACTIVE", currentPeriodEnd: new Date(Date.now() - 30 * DAY) } });
    expect(await renderTariff(f.B.user.id)).toContain("Jen pro čtení");
    expect(await checkout(f.B.user.id, f.B.org.id, "START", "MONTH", "sandbox", new FakeBillingProvider())).toEqual({ ok: true });
    const sub = await db.subscription.findUniqueOrThrow({ where: { orgId: f.B.org.id } });
    expect(sub.status).toBe("ACTIVE");
    expect(sub.currentPeriodEnd.getTime()).toBeGreaterThan(Date.now() + 27 * DAY);
  });

  it("refuses ENTERPRISE and FREE checkout, TEST plans in production, a provider outage, a worker and an unverified owner", async () => {
    const billing = new FakeBillingProvider();
    expect(await checkout(f.C.user.id, f.C.org.id, "ENTERPRISE", "MONTH", "sandbox", billing)).toEqual({ ok: false, code: "NO_SELF_CHECKOUT" });
    expect(await startTrial(f.C.user.id, f.C.org.id, "ENTERPRISE", "MONTH", "sandbox")).toEqual({ ok: false, code: "NO_SELF_CHECKOUT" });
    expect(await checkout(f.C.user.id, f.C.org.id, "FREE", "MONTH", "sandbox", billing)).toEqual({ ok: false, code: "NO_SELF_CHECKOUT" });
    expect(await checkout(f.C.user.id, f.C.org.id, "NOPE", "MONTH", "sandbox", billing)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await checkout(f.C.user.id, f.C.org.id, "START", "MONTH", "production", billing)).toEqual({ ok: false, code: "PLAN_NOT_APPROVED" });
    expect(await startTrial(f.C.user.id, f.C.org.id, "START", "MONTH", "production")).toEqual({ ok: false, code: "PLAN_NOT_APPROVED" });
    billing.outage = true;
    expect(await checkout(f.C.user.id, f.C.org.id, "START", "MONTH", "sandbox", billing)).toEqual({ ok: false, code: "BILLING_UNAVAILABLE" });
    billing.outage = false;
    expect(await checkout(f.A_w.user.id, f.A.org.id, "PRO", "MONTH", "sandbox", billing)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await startTrial(f.A_unverified.user.id, f.A_unverified.org.id, "PRO", "MONTH", "sandbox")).toEqual({ ok: false, code: "IDENTITY_REQUIRED" });
    expect(billing.checkouts).toEqual([]);
    expect(await db.subscription.count({ where: { orgId: { in: [f.C.org.id, f.A_unverified.org.id] } } })).toBe(0);
  });
});
