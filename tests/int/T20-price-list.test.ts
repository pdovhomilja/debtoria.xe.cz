import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { appEnv, grantU1 } from "./channel-setup";
import { dealOnCase, dealWorld, setD1, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { proposeTerms, approveDeal, confirmDeal } = await import("@/lib/services/deals");
const { sendFree } = await import("@/lib/services/channels");
const { setProdat } = await import("@/lib/services/readiness");
const { default: ReadinessPage } = await import("@/app/[locale]/admin/pripravenost/page");

let w: DealWorld;
let adminId: string;

beforeAll(async () => {
  w = await dealWorld(db);
  adminId = (await db.user.create({ data: { email: "admin-e04@test.cz", role: "ADMIN", mfaEnabled: true } })).id;
});

// The readiness page as an admin sees it.
const readinessPage = async () => {
  sessionCookie = (await db.session.create({ data: { userId: adminId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
  return renderToStaticMarkup(await ReadinessPage({ params: Promise.resolve({ locale: "cs" }), searchParams: Promise.resolve({}) }));
};
const listed = (html: string) => [...html.matchAll(/data-item="([^"]+)"/g)].map((m) => m[1]);

// The owner proposes and approves; returns the version the counterparty would confirm.
async function approvedByA(who: "B" | "C", environment: "sandbox" | "production") {
  const { f, channel } = w;
  const p = await proposeTerms(f.A.user.id, f.A.org.id, channel[who], { price: "250000" }, environment);
  if (!p.ok) throw new Error(p.code);
  expect(await approveDeal(f.A.user.id, f.A.org.id, p.versionId, environment)).toMatchObject({ ok: true, status: "AWAITING_COUNTERPARTY" });
  return p.versionId;
}

const nothingCommitted = async () => {
  expect(await db.feeCharge.count()).toBe(0);
  expect(await db.deal.count({ where: { status: "AGREED" } })).toBe(0);
  expect((await db.case.findUniqueOrThrow({ where: { id: w.caseId } })).activeDealId).toBeNull();
};

describe("T20 missing or changed price list", () => {
  it("refuses B's final confirmation with FEE_SCHEDULE_CHANGED when D1 points to another schedule after A's approval; a free message still delivers", async () => {
    const { f, channel } = w;
    const v1 = await approvedByA("B", "sandbox");
    await setD1(db, 2);
    expect(await confirmDeal(f.B.user.id, f.B.org.id, v1, "b-1", "sandbox")).toEqual({ ok: false, code: "FEE_SCHEDULE_CHANGED" });
    // The screen's button goes through approveDeal: the same refusal, and no new version reopens the deal.
    const versions = await db.dealVersion.count();
    expect(await approveDeal(f.B.user.id, f.B.org.id, v1, "sandbox", "b-1b")).toEqual({ ok: false, code: "FEE_SCHEDULE_CHANGED" });
    expect(await db.dealVersion.count()).toBe(versions);
    expect(await db.deal.findFirstOrThrow({ where: { counterpartyOrgId: f.B.org.id } })).toMatchObject({ currentVersionId: v1, status: "AWAITING_COUNTERPARTY" });
    await nothingCommitted();
    expect(await db.approval.count({ where: { dealVersionId: v1 } })).toBe(1);

    await grantU1(db, w, f.B.org.id);
    expect(await sendFree(f.B.user.id, f.B.org.id, channel.B, { body: "Ceník se změnil?" }, "sandbox")).toEqual({ ok: true, messageId: expect.any(String) });
    await setD1(db, 1);
  });

  it("refuses with FEE_SCHEDULE_CHANGED when D1 or the schedule row is removed", async () => {
    const { f } = w;
    const v = (await db.deal.findFirstOrThrow({ where: { counterpartyOrgId: f.B.org.id } })).currentVersionId!;
    const d1 = await db.config.delete({ where: { key_environment: { key: "d1", environment: "sandbox" } } });
    expect(await confirmDeal(f.B.user.id, f.B.org.id, v, "b-2", "sandbox")).toEqual({ ok: false, code: "FEE_SCHEDULE_CHANGED" });
    await db.config.create({ data: { key: d1.key, environment: d1.environment, status: d1.status, value: d1.value! } });

    const schedule = await db.feeSchedule.delete({ where: { dealType_version_environment: { dealType: "SELL", version: 1, environment: "sandbox" } } });
    expect(await confirmDeal(f.B.user.id, f.B.org.id, v, "b-3", "sandbox")).toEqual({ ok: false, code: "FEE_SCHEDULE_CHANGED" });
    await db.feeSchedule.create({ data: { ...schedule, payers: schedule.payers! } });
    await nothingCommitted();
  });

  it("refuses CONFIG_NOT_APPROVED in production while the fee schedule is TEST, also with D1 approved; the reasons are the ones /admin/pripravenost lists; messaging works", async () => {
    const { f, channel } = w;
    await db.config.create({ data: { key: "d1", environment: "production", status: "APPROVED", value: { feeScheduleVersion: { COLLECT: 1, SELL: 1 } } } });
    const v = await approvedByA("C", "production");
    const refused = await confirmDeal(f.C.user.id, f.C.org.id, v, "c-1", "production");
    expect(refused).toMatchObject({ ok: false, code: "CONFIG_NOT_APPROVED", missing: expect.arrayContaining(["feeSchedule:SELL"]) });
    expect(refused).not.toMatchObject({ missing: expect.arrayContaining(["config:d1"]) });
    expect(await approveDeal(f.C.user.id, f.C.org.id, v, "production", "c-1b")).toEqual(refused);
    // Every reason given is on the page, under PRODAT.
    const html = await readinessPage();
    const sell = html.slice(html.indexOf('data-module="sell"'));
    for (const item of (refused as { missing: string[] }).missing) expect(listed(sell)).toContain(item);
    // D1 itself not approved: the same refusal, now also naming D1.
    await db.config.update({ where: { key_environment: { key: "d1", environment: "production" } }, data: { status: "TEST" } });
    expect(await confirmDeal(f.C.user.id, f.C.org.id, v, "c-2", "production")).toMatchObject({ ok: false, code: "CONFIG_NOT_APPROVED", missing: expect.arrayContaining(["config:d1"]) });
    await nothingCommitted();

    await grantU1(db, w, f.C.org.id);
    expect(await sendFree(f.C.user.id, f.C.org.id, channel.C, { body: "Kdy to půjde?" }, "production")).toEqual({ ok: true, messageId: expect.any(String) });
  });

  it("charges 600 Kč to the owner and 400 Kč to the counterparty under the two-payer schedule, nothing else", async () => {
    const { f } = w;
    await setD1(db, 2);
    const deal = await db.deal.findFirstOrThrow({ where: { counterpartyOrgId: f.B.org.id } });
    // A's approval writes the version with the new schedule (A15 versioning); B completes it.
    const old = deal.currentVersionId!;
    expect(await approveDeal(f.A.user.id, f.A.org.id, old, "sandbox")).toEqual({ ok: false, code: "STALE_VERSION" });
    const v2 = (await db.deal.findUniqueOrThrow({ where: { id: deal.id } })).currentVersionId!;
    expect(await approveDeal(f.A.user.id, f.A.org.id, v2, "sandbox")).toMatchObject({ ok: true });
    expect(await confirmDeal(f.B.user.id, f.B.org.id, v2, "b-4", "sandbox")).toMatchObject({ ok: true, status: "AGREED" });

    const fees = await db.feeCharge.findMany({ select: { payerOrgId: true, amount: true }, orderBy: { amount: "desc" } });
    expect(fees.map((c) => ({ payerOrgId: c.payerOrgId, amount: c.amount.toFixed(2) }))).toEqual([
      { payerOrgId: f.A.org.id, amount: "600.00" },
      { payerOrgId: f.B.org.id, amount: "400.00" },
    ]);
  });
});

const D_VALUES = {
  d1: { feeScheduleVersion: { COLLECT: 1, SELL: 1 } },
  d2: { bindingMoment: "SECOND_APPROVAL", feePaidBeforeU3: false, purchasePriceBeforeU3: true, contractSignature: "SANDBOX_QES", completionVerifiedBy: "SUPPORT" },
  d3: { u1MaxDays: 14, revealPartiesAt: "U2_CONFIRMATION", handoverPackage: "LISTED_DOCS_ONLY" },
  d4: { minManageStage: "LAWSUIT_DRAFTED", allowOnClientInstruction: true, manualAgencyCheck: true },
  d5: { smsConsumeOn: "ACCEPTED" },
  d6: { graceDays: 7 },
  d7: { cancelAfterAgreed: "SUPPORT_WITH_REASON", retention: null },
  modules: { manage: true, collect: true, sell: false },
};
const TEMPLATE_TYPES = ["CLAIM_STATEMENT", "REMINDER", "PRESUIT_DRAFT", "LAWSUIT_DRAFT", "EVIDENCE_LIST", "AGENCY_MANDATE", "ASSIGNMENT_CONTRACT", "ASSIGNMENT_NOTICE"] as const;

// Pavel approves every production item; PRODAT stays switched off (O16).
async function approveEverything() {
  for (const [key, value] of Object.entries(D_VALUES)) {
    await db.config.upsert({
      where: { key_environment: { key, environment: "production" } },
      update: { status: "APPROVED", value },
      create: { key, environment: "production", status: "APPROVED", value },
    });
  }
  await db.plan.updateMany({ where: { environment: "production" }, data: { status: "APPROVED" } });
  await db.feeSchedule.updateMany({ where: { environment: "production" }, data: { status: "APPROVED" } });
  for (const type of TEMPLATE_TYPES) {
    await db.documentTemplate.upsert({
      where: { type_countryCode_language_version: { type, countryCode: "CZ", language: "CS", version: 1 } },
      update: { status: "ATTORNEY_APPROVED" },
      create: { type, countryCode: "CZ", language: "CS", version: 1, body: "test", kind: "CONTRACT", status: "ATTORNEY_APPROVED" },
    });
  }
  Object.assign(appEnv, { PROVIDER_BILLING: "stripe", PROVIDER_EMAIL: "smtp", PROVIDER_IDENTITY: "bankid", PROVIDER_RENDERER: "gotenberg" });
}

describe("T20 production readiness (E04)", () => {
  it("orders and checkout in production are refused with the items the page lists, and write nothing", async () => {
    const { f } = w;
    const { checkout } = await import("@/lib/services/subscriptions");
    const { orderDocument } = await import("@/lib/services/orders");
    const { orderPackage } = await import("@/lib/services/packages");
    const { orderListingAd } = await import("@/lib/services/offers");
    const { FakeBillingProvider } = await import("@/lib/providers/fakes/billing");
    const refusal = (item: string) => ({ ok: false, code: "CONFIG_NOT_APPROVED", missing: expect.arrayContaining([item]) });
    const orders = await db.order.count();

    await db.plan.update({ where: { code_environment: { code: "START", environment: "production" } }, data: { status: "APPROVED" } });
    expect(await checkout(f.A.user.id, f.A.org.id, "START", "MONTH", "production", new FakeBillingProvider())).toMatchObject(refusal("provider:billing"));
    expect(await orderDocument(f.A.user.id, w.caseId, "PRESUIT_DRAFT", "e04-doc", "production")).toMatchObject(refusal("template:PRESUIT_DRAFT"));
    const sms = { code: "SMS_10", units: 10, validDays: 30, price: "250.00", currency: "CZK", vatPct: "21.00" };
    await db.config.create({ data: { key: "d6", environment: "production", status: "APPROVED", value: { graceDays: 7, packages: [sms] } } });
    expect(await orderPackage(f.A.user.id, f.A.org.id, "SMS_10", "e04-sms", "production")).toMatchObject(refusal("provider:email"));
    await db.config.create({ data: { key: "modules", environment: "production", status: "APPROVED", value: { manage: true, collect: true, sell: true } } });
    // F1's offer closed when its deal was agreed (U06): the ad is ordered on a fresh SELL offer.
    const { publishOffer } = await import("@/lib/services/offers");
    const kase = await db.case.create({
      data: { reference: "CZ-E04-AD", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "1000.00", currency: "CZK" },
    });
    const offer = await publishOffer(f.A.user.id, kase.id, "SELL", "sandbox");
    if (!offer.ok) throw new Error(offer.code);
    expect(await orderListingAd(f.A.user.id, offer.offerId, "e04-ad", "production")).toMatchObject(refusal("feeSchedule:SELL"));
    expect(await db.order.count()).toBe(orders);
  });

  it("with every item APPROVED only PRODAT is listed (off); an admin turns it on only with a reason, leaving an audit row; then the page lists nothing and a final confirmation goes through", async () => {
    const { f } = w;
    await approveEverything();
    expect(listed(await readinessPage())).toEqual(["module:sell"]);
    // D5 (providers and channels) still TEST: listed for every module and refused like any other item.
    await db.config.update({ where: { key_environment: { key: "d5", environment: "production" } }, data: { status: "TEST" } });
    expect(listed(await readinessPage())).toEqual(["config:d5", "config:d5", "module:sell", "config:d5"]);
    const { productionGate } = await import("@/lib/services/readiness");
    expect(await productionGate(db, "collect", "production")).toEqual({ ok: false, code: "CONFIG_NOT_APPROVED", missing: ["config:d5"] });
    await db.config.update({ where: { key_environment: { key: "d5", environment: "production" } }, data: { status: "APPROVED" } });

    expect(await setProdat(adminId, true, "  ", "production")).toEqual({ ok: false, code: "REASON_REQUIRED" });
    expect(await setProdat(f.S.user.id, true, "AML posouzeno", "production")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await db.auditLog.count({ where: { action: "prodat.switch" } })).toBe(0);
    expect(await setProdat(adminId, true, "AML role posouzena advokátem 2026-12-01", "production")).toEqual({ ok: true, enabled: true });
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "prodat.switch" } });
    expect(audit).toMatchObject({ actorId: adminId, environment: "production", metadata: { enabled: true }, reason: "AML role posouzena advokátem 2026-12-01" });
    expect(listed(await readinessPage())).toEqual([]);

    // A fresh COLLECT deal of A with C: A's production approval writes the version with the production schedule.
    const kase = await db.case.create({
      data: { reference: "CZ-E04-1", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "1000.00", currency: "CZK" },
    });
    const v1 = await dealOnCase(db, kase.id, f.A, f.C);
    expect(await approveDeal(f.A.user.id, f.A.org.id, v1, "production")).toEqual({ ok: false, code: "STALE_VERSION" });
    const deal = await db.deal.findFirstOrThrow({ where: { offer: { caseId: kase.id } } });
    expect(await approveDeal(f.A.user.id, f.A.org.id, deal.currentVersionId!, "production")).toMatchObject({ ok: true });
    expect(await confirmDeal(f.C.user.id, f.C.org.id, deal.currentVersionId!, "c-e04", "production")).toMatchObject({ ok: true, status: "AGREED" });
  });
});
