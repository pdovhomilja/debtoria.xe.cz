import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { seedPriceList } from "@/prisma/price-list";
import { FakeSmsProvider } from "@/lib/providers/fakes/sms";
import { createFixtures, type Fixtures } from "./fixtures";

// MinIO is the outside boundary: an in-memory bucket stands in for it (the e-mail reminder reads the stored bytes).
const bucket = vi.hoisted(() => new Map<string, { content: Buffer; contentType: string }>());
vi.mock("@/lib/providers/storage", () => ({
  storage: {
    put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }),
    get: async (key: string) => bucket.get(key)!,
  },
}));
vi.mock("@/lib/env", async () => ({ env: { ...(await import("./channel-setup")).appEnv, PROVIDER_EMAIL: "outbox" } }));
vi.mock("server-only", () => ({}));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { orderPackage, sendAutomaticSms, recordSmsReceipt } = await import("@/lib/services/packages");
const { sendReminder } = await import("@/lib/services/dispatch");
const { notify } = await import("@/lib/services/notify");
const { default: PackagesPage } = await import("@/app/[locale]/(panel)/panel/balicky/page");

const DAY = 86_400_000;
const SMS_10 = { code: "SMS_10", units: 10, validDays: 30, price: "250.00", currency: "CZK", vatPct: "21.00" };

let f: Fixtures;
let caseId: string;
let versionId: string;
let n = 0;
const key = () => `t24-${++n}`;
const usages = () => db.packageUsage.count();

// A current reminder version of A's case, stored in the in-memory bucket.
async function reminderVersion(forCase: string, version: number): Promise<string> {
  const objectKey = `cases/${forCase}/reminder-${version}.html`;
  bucket.set(objectKey, { content: Buffer.from(`<p>Upomínka ${version}</p>`), contentType: "text/html" });
  const v = await db.documentVersion.create({
    data: { caseId: forCase, docType: "reminder", version, authorUserId: f.A.user.id, authorRole: "OWNER", purpose: "upomínka", visibility: "OWNER_ONLY", origin: "GENERATED", objectKey, sha256: "x" },
    select: { id: true },
  });
  return v.id;
}

beforeAll(async () => {
  f = await createFixtures(db);
  await seedPriceList(db);
  await db.config.createMany({
    data: [
      { key: "d5", environment: "sandbox", status: "TEST", value: { smsConsumeOn: "ACCEPTED", debtorChannels: ["EMAIL"] } },
      { key: "d6", environment: "sandbox", status: "TEST", value: { graceDays: 7, packages: [SMS_10] } },
    ],
  });
  // A pays SCALE for a year: packages need a paid plan (O1), and the clock moves past 30 days below.
  await db.subscription.create({ data: { orgId: f.A.org.id, planCode: "SCALE", period: "YEAR", status: "ACTIVE", currentPeriodEnd: new Date(Date.now() + 365 * DAY) } });
  await db.debtor.update({ where: { id: f.D.id }, data: { phone: "+420777000111" } });
  const kase = await db.case.create({
    data: { reference: "CZ-T24-1", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "400000.00", currency: "CZK", manageStage: "ACTIVE" },
    select: { id: true },
  });
  caseId = kase.id;
  versionId = await reminderVersion(caseId, 1);
});

afterEach(() => vi.useRealTimers());

describe("T24 SMS package", () => {
  it("refuses an automatic SMS with no package: PACKAGE_REQUIRED, nothing sent, 0 usage", async () => {
    const sms = new FakeSmsProvider();
    expect(await sendAutomaticSms(versionId, key(), "sandbox", sms)).toEqual({ ok: false, code: "PACKAGE_REQUIRED" });
    expect(sms.sent).toHaveLength(0);
    expect(await usages()).toBe(0);
    expect(await db.dispatch.count()).toBe(0);
  });

  it("orders SMS_10 once per idempotency key: one Order, one FeeCharge PACKAGE at the D6 price, 10 units for 30 days", async () => {
    const k = key();
    const first = await orderPackage(f.A.user.id, f.A.org.id, "SMS_10", k, "sandbox");
    expect(first).toEqual({ ok: true, orderId: expect.any(String) });
    expect(await orderPackage(f.A.user.id, f.A.org.id, "SMS_10", k, "sandbox")).toEqual({ ok: true, orderId: first.ok && first.orderId, replay: true });

    const charges = await db.feeCharge.findMany({ select: { kind: true, amount: true, currency: true, vatPct: true, payerOrgId: true, orderId: true } });
    expect(charges.map((c) => ({ ...c, amount: c.amount.toFixed(2), vatPct: c.vatPct.toFixed(2) }))).toEqual([
      { kind: "PACKAGE", amount: "250.00", currency: "CZK", vatPct: "21.00", payerOrgId: f.A.org.id, orderId: first.ok && first.orderId },
    ]);
    const [balance] = await db.packageBalance.findMany();
    expect(balance).toMatchObject({ orgId: f.A.org.id, packageCode: "SMS_10", unitsTotal: 10 });
    expect(Math.round((balance.validUntil.getTime() - Date.now()) / DAY)).toBe(30);
    expect(await db.auditLog.count({ where: { action: "package.ordered", actingForOrgId: f.A.org.id } })).toBe(1);
  });

  it("uses 1 unit for 1 accepted SMS; the delivery receipt replayed twice leaves it at 1", async () => {
    const sms = new FakeSmsProvider();
    const sent = await sendAutomaticSms(versionId, key(), "sandbox", sms);
    expect(sent).toEqual({ ok: true, dispatchId: expect.any(String) });
    expect(sms.sent).toEqual([expect.objectContaining({ to: "+420777000111" })]);
    expect(await usages()).toBe(1);

    const receipt = sms.receipt(sms.sent[0].providerRef);
    expect(await recordSmsReceipt(receipt, "sandbox")).toEqual({ ok: true });
    expect(await recordSmsReceipt(receipt, "sandbox")).toEqual({ ok: true });
    expect(await usages()).toBe(1);
    const d = await db.dispatch.findUniqueOrThrow({ where: { id: sent.ok ? sent.dispatchId : "" } });
    expect(d).toMatchObject({ channel: "SMS", status: "DELIVERED", recipient: "+420777000111", providerRef: sms.sent[0].providerRef });
  });

  it("sends 9 more, refuses the 10th with PACKAGE_EXHAUSTED and buys nothing; a notification and a debtor e-mail on the way use no unit", async () => {
    const sms = new FakeSmsProvider();
    const results = [];
    for (let i = 0; i < 10; i++) {
      results.push(await sendAutomaticSms(versionId, key(), "sandbox", sms));
      if (i === 4) {
        await notify(f.A.user.id, "case.updated", { caseId });
        expect(await sendReminder(f.A.user.id, versionId, key(), "sandbox")).toEqual({ ok: true, dispatchId: expect.any(String) });
      }
    }
    expect(results.slice(0, 9).every((r) => r.ok)).toBe(true);
    expect(results[9]).toEqual({ ok: false, code: "PACKAGE_EXHAUSTED" });
    expect(sms.sent).toHaveLength(9);
    expect(await usages()).toBe(10);
    expect(await db.order.count()).toBe(1);
    expect(await db.feeCharge.count()).toBe(1);
    // The free sends went out: one in-app notification row and one outbox e-mail.
    expect(await db.notification.count({ where: { userId: f.A.user.id, template: "case.updated", channel: "inapp" } })).toBe(1);
    expect(await db.outboxEmail.count()).toBe(1);
    expect(await db.dispatch.count({ where: { channel: "EMAIL", status: "ACCEPTED" } })).toBe(1);
  });

  it("refuses with PACKAGE_EXPIRED once the clock passes validUntil, units left or not", async () => {
    const k = key();
    expect((await orderPackage(f.A.user.id, f.A.org.id, "SMS_10", k, "sandbox")).ok).toBe(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 31 * DAY);
    const sms = new FakeSmsProvider();
    expect(await sendAutomaticSms(versionId, key(), "sandbox", sms)).toEqual({ ok: false, code: "PACKAGE_EXPIRED" });
    expect(sms.sent).toHaveLength(0);
    expect(await usages()).toBe(10);
  });

  it("never overdraws: 12 SMS at once on a fresh package → 10 accepted, 2 PACKAGE_EXHAUSTED, 10 units on that package", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 31 * DAY); // the first two packages are expired
    const order = await orderPackage(f.A.user.id, f.A.org.id, "SMS_10", key(), "sandbox");
    if (!order.ok) throw new Error(order.code);
    // A slow gateway: every check runs before the first acceptance, so only the reservation of
    // in-flight SMS stops the overdraft.
    const sms = new FakeSmsProvider();
    const send = sms.send.bind(sms);
    sms.send = async (m) => (await new Promise((r) => setTimeout(r, 200)), send(m));
    const results = await Promise.all(Array.from({ length: 12 }, () => sendAutomaticSms(versionId, key(), "sandbox", sms)));
    expect(results.filter((r) => r.ok)).toHaveLength(10);
    expect(results.filter((r) => !r.ok)).toEqual(Array(2).fill({ ok: false, code: "PACKAGE_EXHAUSTED" }));
    const fresh = await db.packageBalance.findUniqueOrThrow({ where: { orderId: order.orderId }, select: { _count: { select: { usages: true } } } });
    expect(fresh._count.usages).toBe(10);
    expect(await db.order.count()).toBe(3);
  }, 30_000);

  it("uses no unit when the provider is down (SEND_FAILED), and the repeat of that key sends nothing", async () => {
    const order = await orderPackage(f.A.user.id, f.A.org.id, "SMS_10", key(), "sandbox");
    if (!order.ok) throw new Error(order.code);
    const before = await usages();
    const sms = new FakeSmsProvider();
    sms.outage = true;
    const k = key();
    expect(await sendAutomaticSms(versionId, k, "sandbox", sms)).toEqual({ ok: false, code: "SEND_FAILED" });
    sms.outage = false;
    expect(await sendAutomaticSms(versionId, k, "sandbox", sms)).toEqual({ ok: false, code: "SEND_FAILED" });
    expect(sms.sent).toHaveLength(0);
    expect(await usages()).toBe(before);
    // The failed SMS holds no unit: the next one goes out.
    expect((await sendAutomaticSms(versionId, key(), "sandbox", sms)).ok).toBe(true);
    expect(await usages()).toBe(before + 1);
  });

  it("keeps production SMS off: SMS_OFF, nothing sent", async () => {
    const sms = new FakeSmsProvider();
    expect(await sendAutomaticSms(versionId, key(), "production", sms)).toEqual({ ok: false, code: "SMS_OFF" });
    expect(sms.sent).toHaveLength(0);
  });

  it("stops a disputed case's SMS", async () => {
    await db.case.update({ where: { id: caseId }, data: { disputeState: "DISPUTED" } });
    try {
      expect(await sendAutomaticSms(versionId, key(), "sandbox", new FakeSmsProvider())).toEqual({ ok: false, code: "DISPUTED" });
    } finally {
      await db.case.update({ where: { id: caseId }, data: { disputeState: "NONE" } });
    }
  });

  it("refuses orders: FREE firm → PLAN_REQUIRED, unknown code or no price list → PACKAGE_NOT_AVAILABLE, Z for A → FORBIDDEN; none of them charge", async () => {
    const before = await db.feeCharge.count();
    expect(await orderPackage(f.B.user.id, f.B.org.id, "SMS_10", key(), "sandbox")).toEqual({ ok: false, code: "PLAN_REQUIRED" });
    expect(await orderPackage(f.A.user.id, f.A.org.id, "SMS_999", key(), "sandbox")).toEqual({ ok: false, code: "PACKAGE_NOT_AVAILABLE" });
    expect(await orderPackage(f.A.user.id, f.A.org.id, "SMS_10", key(), "production")).toEqual({ ok: false, code: "PACKAGE_NOT_AVAILABLE" });
    expect(await orderPackage(f.Z.user.id, f.A.org.id, "SMS_10", key(), "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await orderPackage(null, f.A.org.id, "SMS_10", key(), "sandbox")).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await db.feeCharge.count()).toBe(before);
  });
});

describe("T03 firm separation, worker limits", () => {
  it("refuses worker A_w ordering a package for A: FORBIDDEN, no Order", async () => {
    const before = await db.order.count();
    expect(await orderPackage(f.A_w.user.id, f.A.org.id, "SMS_10", key(), "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await db.order.count()).toBe(before);
  });
});

describe("Balíčky page", () => {
  it("shows A the orderable SMS_10 (TEST price) and each package's units left and state", async () => {
    sessionCookie = (await db.session.create({ data: { userId: f.A.user.id, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
    const html = renderToStaticMarkup(await PackagesPage({ params: Promise.resolve({ locale: "cs" }), searchParams: Promise.resolve({ result: "PACKAGE_EXHAUSTED" }) })).replace(/\s/g, " ");
    expect(html).toMatch(/<input[^>]*(?=[^>]*name="packageCode")(?=[^>]*value="SMS_10")[^>]*>/);
    expect(html).toContain("250,00 Kč");
    expect(html).toContain("ZKUŠEBNÍ");
    // Packages at this point: two used up, one untouched, one with 9 of 10 left.
    expect(html).toContain("10 / 10");
    expect(html).toContain("9 / 10");
    expect(html.match(/Vyčerpáno/g)).toHaveLength(2);
    expect(html).toContain("Balíček je vyčerpaný");
  });
});
