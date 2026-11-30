import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { seedPriceList } from "@/prisma/price-list";
import { FakeSmsProvider } from "@/lib/providers/fakes/sms";
import { createFixtures, type Fixtures } from "./fixtures";

// Mutable so the route tests can set and unset CRON_SECRET.
const testEnv = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock("@/lib/env", async () => ({ env: Object.assign(testEnv, (await import("./channel-setup")).appEnv) }));
vi.mock("server-only", () => ({}));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { activateReminders, resumeAfterDispute } = await import("@/lib/services/reminders");
const { runDueJobs } = await import("@/lib/services/jobs");
const { recordPayment } = await import("@/lib/services/debtor-payments");
const { POST: tick } = await import("@/app/api/cron/tick/route");
const { default: DocumentsPage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/dokumenty/page");

const DAY = 86_400_000;
const SMS_10 = { code: "SMS_10", units: 10, validDays: 30, price: "250.00", currency: "CZK", vatPct: "21.00" };

let f: Fixtures;
let n = 0;

// An ACTIVE case of A for 4 000 CZK (no interest, no costs) with a current reminder version, so the
// automatic SMS has something to point at.
async function reminderCase(): Promise<string> {
  const c = await db.case.create({
    data: { reference: `CZ-T34-${++n}`, ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "4000.00", currency: "CZK", manageStage: "ACTIVE" },
    select: { id: true },
  });
  await db.documentVersion.create({
    data: { caseId: c.id, docType: "reminder", version: 1, authorUserId: f.A.user.id, authorRole: "OWNER", purpose: "upomínka", visibility: "OWNER_ONLY", origin: "GENERATED", objectKey: `cases/${c.id}/reminder-1.html`, sha256: "x" },
  });
  return c.id;
}

const jobsOf = (caseId: string) => db.job.findMany({ where: { caseId }, orderBy: { runAt: "asc" }, select: { status: true, runAt: true, lastError: true } });
const dispatchesOf = (caseId: string) => db.dispatch.count({ where: { documentVersion: { caseId } } });
const pay = (caseId: string, amount: string, ref: string) => recordPayment(f.A.user.id, caseId, { paidOn: new Date().toISOString().slice(0, 10), amount, externalRef: ref }, "sandbox");

beforeAll(async () => {
  f = await createFixtures(db);
  await seedPriceList(db);
  await db.config.createMany({
    data: [
      { key: "d5", environment: "sandbox", status: "TEST", value: { smsConsumeOn: "ACCEPTED", debtorChannels: ["EMAIL"] } },
      { key: "d6", environment: "sandbox", status: "TEST", value: { graceDays: 7, packages: [SMS_10] } },
    ],
  });
  await db.subscription.create({ data: { orgId: f.A.org.id, planCode: "SCALE", period: "YEAR", status: "ACTIVE", currentPeriodEnd: new Date(Date.now() + 365 * DAY) } });
  await db.debtor.update({ where: { id: f.D.id }, data: { phone: "+420777000111" } });
  // A buys a large package by hand: these tests are about stop rules, not units.
  const order = await db.order.create({
    data: { orgId: f.A.org.id, kind: "PACKAGE", ref: "SMS_10", priceSnapshot: SMS_10, confirmedById: f.A.user.id, confirmedAt: new Date(), idempotencyKey: "t34-order" },
  });
  await db.packageBalance.create({ data: { orgId: f.A.org.id, packageCode: "SMS_10", unitsTotal: 100, validUntil: new Date(Date.now() + 60 * DAY), orderId: order.id } });
});

describe("T34 payment and dispute stop the reminder sequence", () => {
  it("a full payment recorded before the jobs' runAt: every job ends CANCELLED, 0 Dispatch", async () => {
    const caseId = await reminderCase();
    const sms = new FakeSmsProvider();
    expect(await activateReminders(f.A.user.id, caseId, "sandbox")).toEqual({ ok: true });
    expect((await jobsOf(caseId)).map((j) => j.status)).toEqual(["PENDING", "PENDING", "PENDING"]);

    expect(await pay(caseId, "4000.00", "t34-full")).toMatchObject({ ok: true });
    await runDueJobs("sandbox", { now: new Date(Date.now() + 30 * DAY), sms });

    expect((await jobsOf(caseId)).map((j) => j.status)).toEqual(["CANCELLED", "CANCELLED", "CANCELLED"]);
    expect(await dispatchesOf(caseId)).toBe(0);
    expect(sms.sent).toHaveLength(0);
  });

  it("a partial payment: the next message asks for the new balance", async () => {
    const caseId = await reminderCase();
    const sms = new FakeSmsProvider();
    const start = new Date();
    await activateReminders(f.A.user.id, caseId, "sandbox", start);

    await runDueJobs("sandbox", { now: start, sms });
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0].text).toContain("dlužná částka 4 000,00 Kč");

    expect(await pay(caseId, "1500.00", "t34-part")).toMatchObject({ ok: true });
    await runDueJobs("sandbox", { now: new Date(start.getTime() + 8 * DAY), sms });

    expect(sms.sent).toHaveLength(2);
    expect(sms.sent[1].text).toContain("dlužná částka 2 500,00 Kč");
    expect((await jobsOf(caseId)).map((j) => j.status)).toEqual(["DONE", "DONE", "PENDING"]);
    expect(await dispatchesOf(caseId)).toBe(2);
  });

  it("a dispute: the job is PAUSED, stays paused without a resume, and runs after a resume with a reason", async () => {
    const caseId = await reminderCase();
    const sms = new FakeSmsProvider();
    const start = new Date();
    await activateReminders(f.A.user.id, caseId, "sandbox", start);
    // The debtor disputes on the debtor page (B10, T33): stand-in for disputeDebt.
    await db.case.update({ where: { id: caseId }, data: { disputeState: "DISPUTED" } });

    await runDueJobs("sandbox", { now: start, sms });
    expect((await jobsOf(caseId))[0].status).toBe("PAUSED");
    await runDueJobs("sandbox", { now: new Date(start.getTime() + 1 * DAY), sms });
    expect((await jobsOf(caseId))[0].status).toBe("PAUSED");
    expect(sms.sent).toHaveLength(0);

    expect(await resumeAfterDispute(f.A.user.id, caseId, "  ", "sandbox")).toEqual({ ok: false, code: "INVALID" });
    expect(await resumeAfterDispute(f.A_w.user.id, caseId, "dlužník spor stáhl", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await resumeAfterDispute(f.A.user.id, caseId, "dlužník spor stáhl", "sandbox")).toEqual({ ok: true });
    expect((await db.case.findUniqueOrThrow({ where: { id: caseId } })).disputeState).toBe("RESUMED");
    const audit = await db.auditLog.findFirst({ where: { action: "dispute.resumed", entityId: caseId } });
    expect(audit?.reason).toBe("dlužník spor stáhl");

    await runDueJobs("sandbox", { now: new Date(start.getTime() + 2 * DAY), sms });
    expect((await jobsOf(caseId)).map((j) => j.status)).toEqual(["DONE", "PENDING", "PENDING"]);
    expect(sms.sent).toHaveLength(1);
    expect(await dispatchesOf(caseId)).toBe(1);
  });

  it("a resume after a dispute that outlasted every step: one SMS per resume, the rest 7 and 14 days later", async () => {
    const caseId = await reminderCase();
    const sms = new FakeSmsProvider();
    const start = new Date();
    await activateReminders(f.A.user.id, caseId, "sandbox", start);
    await db.case.update({ where: { id: caseId }, data: { disputeState: "DISPUTED" } });
    for (const d of [0, 7, 14]) await runDueJobs("sandbox", { now: new Date(start.getTime() + d * DAY), sms });
    expect((await jobsOf(caseId)).map((j) => j.status)).toEqual(["PAUSED", "PAUSED", "PAUSED"]);

    const resumedAt = new Date(start.getTime() + 20 * DAY);
    expect(await resumeAfterDispute(f.A.user.id, caseId, "spor vyřešen", "sandbox", resumedAt)).toEqual({ ok: true });
    await runDueJobs("sandbox", { now: resumedAt, sms });
    await runDueJobs("sandbox", { now: new Date(resumedAt.getTime() + 5 * 60_000), sms });

    expect(await dispatchesOf(caseId)).toBe(1);
    const jobs = await jobsOf(caseId);
    expect(jobs.map((j) => j.status)).toEqual(["DONE", "PENDING", "PENDING"]);
    expect(jobs.map((j) => j.runAt.getTime() - resumedAt.getTime())).toEqual([0, 7 * DAY, 14 * DAY]);
  });

  it("a tick after a long cron outage sends one step, the next ones keep their spacing", async () => {
    const caseId = await reminderCase();
    const sms = new FakeSmsProvider();
    const start = new Date();
    await activateReminders(f.A.user.id, caseId, "sandbox", start);

    const late = new Date(start.getTime() + 30 * DAY);
    await runDueJobs("sandbox", { now: late, sms });

    expect(await dispatchesOf(caseId)).toBe(1);
    const jobs = await jobsOf(caseId);
    expect(jobs.map((j) => j.status)).toEqual(["DONE", "PENDING", "PENDING"]);
    expect(jobs.slice(1).map((j) => j.runAt.getTime() - late.getTime())).toEqual([7 * DAY, 14 * DAY]);
  });

  it("two ticks in parallel after a long cron outage: still one step per case", async () => {
    const caseId = await reminderCase();
    const start = new Date();
    await activateReminders(f.A.user.id, caseId, "sandbox", start);
    const sms = new FakeSmsProvider();
    const send = sms.send.bind(sms);
    sms.send = async (m) => (await new Promise((r) => setTimeout(r, 200)), send(m));

    const late = new Date(start.getTime() + 30 * DAY);
    await Promise.all([runDueJobs("sandbox", { now: late, sms }), runDueJobs("sandbox", { now: late, sms })]);

    expect(await dispatchesOf(caseId)).toBe(1);
    expect((await jobsOf(caseId)).map((j) => j.status)).toEqual(["DONE", "PENDING", "PENDING"]);
  });

  it("the same payment event twice: one DebtorPayment", async () => {
    const caseId = await reminderCase();
    const first = await pay(caseId, "100.00", "t34-same");
    expect(first).toMatchObject({ ok: true });
    expect(await pay(caseId, "100.00", "t34-same")).toEqual({ ok: false, code: "DUPLICATE", paymentId: (first as { paymentId: string }).paymentId });
    expect(await db.payment.count({ where: { caseId } })).toBe(1);
  });

  it("two ticks in parallel: one Dispatch per job", async () => {
    const start = new Date();
    const cases = [await reminderCase(), await reminderCase(), await reminderCase()];
    for (const c of cases) await activateReminders(f.A.user.id, c, "sandbox", start);
    // A slow gateway keeps each send in flight while the other tick looks at the same jobs.
    const sms = new FakeSmsProvider();
    const send = sms.send.bind(sms);
    sms.send = async (m) => (await new Promise((r) => setTimeout(r, 200)), send(m));

    const ticks = await Promise.all([runDueJobs("sandbox", { now: start, sms }), runDueJobs("sandbox", { now: start, sms })]);

    // Each job is run by exactly one tick: three outcomes in total, all DONE.
    const runs = ticks.reduce((sum, t) => sum + t.DONE + t.CANCELLED + t.PAUSED + t.FAILED, 0);
    expect(runs).toBe(3);
    expect(ticks[0].DONE + ticks[1].DONE).toBe(3);
    for (const c of cases) {
      expect(await dispatchesOf(c)).toBe(1);
      expect((await jobsOf(c)).map((j) => j.status)).toEqual(["DONE", "PENDING", "PENDING"]);
    }
    expect(sms.sent).toHaveLength(3);
  });
});

describe("POST /api/cron/tick", () => {
  const call = (secret?: string) => tick(new Request("https://app.test/api/cron/tick", { method: "POST", headers: secret ? { "x-cron-secret": secret } : {} }));

  it("runs nothing without CRON_SECRET configured (503) or without the right secret header (401)", async () => {
    const caseId = await reminderCase();
    await activateReminders(f.A.user.id, caseId, "sandbox");
    delete testEnv.CRON_SECRET;
    expect((await call("anything")).status).toBe(503);
    testEnv.CRON_SECRET = "t34-cron-secret";
    expect((await call()).status).toBe(401);
    expect((await call("t34-cron-secret-wrong")).status).toBe(401);
    expect((await jobsOf(caseId))[0].status).toBe("PENDING");
    await db.job.deleteMany({ where: { caseId } }); // keep the next test's tick to its own case
  });

  it("with the secret header runs the due jobs and reports the outcomes", async () => {
    testEnv.CRON_SECRET = "t34-cron-secret";
    const caseId = await reminderCase();
    await activateReminders(f.A.user.id, caseId, "sandbox");
    const res = await call("t34-cron-secret");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ DONE: 1, CANCELLED: 0, PAUSED: 0, FAILED: 0 });
    expect((await jobsOf(caseId))[0].status).toBe("DONE");
  });
});

describe("Dokumenty tab: automatic reminders", () => {
  const render = async (id: string, auto?: string) =>
    renderToStaticMarkup(await DocumentsPage({ params: Promise.resolve({ locale: "cs", id }), searchParams: Promise.resolve(auto ? { auto } : {}) })).replace(/\s/g, " ");

  it("offers the switch, then lists the steps; while disputed it asks for the reason to resume", async () => {
    sessionCookie = (await db.session.create({ data: { userId: f.A.user.id, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
    const caseId = await reminderCase();
    expect(await render(caseId)).toContain("Zapnout automatické upomínky");

    await activateReminders(f.A.user.id, caseId, "sandbox");
    await db.case.update({ where: { id: caseId }, data: { disputeState: "DISPUTED" } });
    const html = await render(caseId, "ACTIVATED");
    expect(html).not.toContain("Zapnout automatické upomínky");
    expect(html).toContain("Automatické upomínky jsou zapnuté.");
    expect(html.match(/Naplánováno</g)).toHaveLength(3);
    expect(html).toContain('name="reason"');
    expect(html).toContain("Obnovit");
  });
});
