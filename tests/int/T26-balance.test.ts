import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { F1 } from "@/prisma/f1";
import { seedPriceList } from "@/prisma/price-list";
import { createFixtures, type Fixtures } from "./fixtures";

vi.mock("@/lib/providers/storage", () => ({ storage: { put: async () => undefined } }));
vi.mock("@/lib/env", () => ({ env: { APP_ENV: "sandbox", APP_URL: "https://debtoria.test" } }));
vi.mock("server-only", () => ({}));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { createClaimCase, addClaimItem, confirmClaimItem, activateCase } = await import("@/lib/services/claims");
const { recordPayment, setAllocationMode, readBalance } = await import("@/lib/services/debtor-payments");
const { default: PaymentsPage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/platby/page");

let f: Fixtures;

// F1 (four invoices of 100 000 Kč), confirmed and activated by A.
async function f1Case(debtorKind: "BUSINESS" | "CONSUMER" = "BUSINESS"): Promise<string> {
  const created = await createClaimCase(f.A.user.id, f.A.org.id, { debtor: F1.debtor, debtorKind }, "sandbox");
  if (!created.ok) throw new Error(created.code);
  for (const inv of F1.invoices) {
    const added = await addClaimItem(f.A.user.id, created.caseId, { ...inv, sourceId: `${inv.sourceId}-${created.caseId}` }, null, "sandbox");
    if (!added.ok) throw new Error(added.code);
    await confirmClaimItem(f.A.user.id, added.itemId, "sandbox");
  }
  const activated = await activateCase(f.A.user.id, created.caseId, "sandbox");
  if (!activated.ok) throw new Error(activated.code);
  return created.caseId;
}

const pay = (amount: string, externalRef: string) => ({ paidOn: "2026-11-20", amount, externalRef });

async function principal(caseId: string): Promise<string> {
  const b = await readBalance(f.A.user.id, caseId);
  if (!b.ok) throw new Error(b.code);
  return b.value.principal;
}

beforeAll(async () => {
  f = await createFixtures(db);
  await db.config.create({ data: { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } } });
  await seedPriceList(db);
  // FREE allows one case a month: A is on a paid trial so the file can open several F1 cases.
  await db.subscription.create({
    data: { orgId: f.A.org.id, planCode: "SCALE", period: "MONTH", status: "TRIALING", trialEndsAt: new Date(Date.now() + 864e5), currentPeriodEnd: new Date(Date.now() + 864e5) },
  });
});

describe("T26 balance after a debtor payment (B04)", () => {
  it("F1, interest NONE, payment 50 000 → principal 350 000,00; interest and costs 0", async () => {
    const caseId = await f1Case();
    const r = await recordPayment(f.A.user.id, caseId, pay("50000.00", "VS-2026-1"), "sandbox");
    expect(r).toMatchObject({ ok: true });
    const b = await readBalance(f.A.user.id, caseId);
    expect(b).toEqual({
      ok: true,
      value: { costs: "0.00", lateInterest: "0.00", interest: "0.00", principal: "350000.00", total: "350000.00", overpaid: "0.00", order: "BUSINESS", reason: null, canRecord: true },
    });
    const row = await db.payment.findFirstOrThrow({ where: { caseId } });
    expect(row).toMatchObject({ source: "CREDITOR_RECORDED", status: "RECEIVED", externalRef: "VS-2026-1", recordedById: f.A.user.id });
    expect(row.amount.toString()).toBe("50000");
    expect(await db.auditLog.count({ where: { action: "payment.record", entityId: row.id, actingForOrgId: f.A.org.id } })).toBe(1);
    expect((await db.case.findUniqueOrThrow({ where: { id: caseId } })).manageStage).toBe("ACTIVE");
  });

  it("the full balance paid → PAID; nothing more can be recorded on the case", async () => {
    const caseId = await f1Case();
    await recordPayment(f.A.user.id, caseId, pay("150000.00", "a"), "sandbox");
    expect((await db.case.findUniqueOrThrow({ where: { id: caseId } })).manageStage).toBe("ACTIVE");
    expect(await recordPayment(f.A.user.id, caseId, pay("250000.00", "b"), "sandbox")).toMatchObject({ ok: true });
    expect((await db.case.findUniqueOrThrow({ where: { id: caseId } })).manageStage).toBe("PAID");
    expect(await principal(caseId)).toBe("0.00");
    expect(await recordPayment(f.A.user.id, caseId, pay("1.00", "c"), "sandbox")).toEqual({ ok: false, code: "CASE_CLOSED" });
  });

  it("an overpayment is recorded, the case is PAID and the surplus is shown", async () => {
    const caseId = await f1Case();
    await recordPayment(f.A.user.id, caseId, pay("400100.50", "all"), "sandbox");
    const b = await readBalance(f.A.user.id, caseId);
    expect(b.ok && [b.value.total, b.value.overpaid]).toEqual(["0.00", "100.50"]);
    expect((await db.case.findUniqueOrThrow({ where: { id: caseId } })).manageStage).toBe("PAID");
  });

  it("bad input → INVALID, nothing written", async () => {
    const caseId = await f1Case();
    for (const bad of [pay("0", "x"), pay("-5", "x"), pay("10.555", "x"), pay("10", " "), { ...pay("10", "x"), paidOn: "20.11.2026" }]) {
      expect(await recordPayment(f.A.user.id, caseId, bad, "sandbox")).toEqual({ ok: false, code: "INVALID" });
    }
    expect(await db.payment.count({ where: { caseId } })).toBe(0);
  });
});

describe("T17 the same bank reference twice → one DebtorPayment (B04)", () => {
  it("one after the other: the second answers DUPLICATE with the first payment", async () => {
    const caseId = await f1Case();
    const first = await recordPayment(f.A.user.id, caseId, pay("50000.00", "BANK-77"), "sandbox");
    if (!first.ok) throw new Error(first.code);
    expect(await recordPayment(f.A.user.id, caseId, pay("50000.00", "BANK-77"), "sandbox")).toEqual({ ok: false, code: "DUPLICATE", paymentId: first.paymentId });
    expect(await db.payment.count({ where: { caseId } })).toBe(1);
    expect(await principal(caseId)).toBe("350000.00");
  });

  it("20 at the same moment: one row, one audit row, principal 350 000,00", async () => {
    const caseId = await f1Case();
    const results = await Promise.all(Array.from({ length: 20 }, () => recordPayment(f.A.user.id, caseId, pay("50000.00", "BANK-RACE"), "sandbox")));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.code === "DUPLICATE")).toHaveLength(19);
    expect(await db.payment.count({ where: { caseId } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: "payment.record", metadata: { path: ["caseId"], equals: caseId } } })).toBe(1);
    expect(await principal(caseId)).toBe("350000.00");
  });

  it("the same reference on another case is a different payment", async () => {
    const [c1, c2] = [await f1Case(), await f1Case()];
    expect(await recordPayment(f.A.user.id, c1, pay("10.00", "SAME"), "sandbox")).toMatchObject({ ok: true });
    expect(await recordPayment(f.A.user.id, c2, pay("10.00", "SAME"), "sandbox")).toMatchObject({ ok: true });
  });
});

describe("T34 part: who records, allocation mode (B04)", () => {
  it("a worker (even assigned) → FORBIDDEN; another firm → NOT_FOUND; no session → UNAUTHENTICATED", async () => {
    const caseId = await f1Case();
    await db.caseAssignment.create({ data: { caseId, userId: f.A_w.user.id } });
    expect(await recordPayment(f.A_w.user.id, caseId, pay("1.00", "w"), "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await recordPayment(f.B.user.id, caseId, pay("1.00", "b"), "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await recordPayment(null, caseId, pay("1.00", "n"), "sandbox")).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await db.payment.count({ where: { caseId } })).toBe(0);
  });

  it("an agency with a live mandate records AGENCY_RECORDED for its own firm; a revoked mandate → NOT_FOUND", async () => {
    const caseId = await f1Case();
    const right = await db.caseRight.create({ data: { caseId, orgId: f.X.org.id, kind: "AGENCY_MANDATE" } });
    const r = await recordPayment(f.X.user.id, caseId, pay("1000.00", "AG-1"), "sandbox");
    if (!r.ok) throw new Error(r.code);
    expect(await db.payment.findUniqueOrThrow({ where: { id: r.paymentId } })).toMatchObject({ source: "AGENCY_RECORDED", recordedById: f.X.user.id });
    expect(await db.auditLog.count({ where: { action: "payment.record", entityId: r.paymentId, actingForOrgId: f.X.org.id } })).toBe(1);
    // The other agency holds no mandate.
    expect(await recordPayment(f.Y.user.id, caseId, pay("1.00", "AG-Y"), "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    await db.caseRight.update({ where: { id: right.id }, data: { revokedAt: new Date() } });
    expect(await recordPayment(f.X.user.id, caseId, pay("1.00", "AG-2"), "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
  });

  it("the order follows debtorKind; PRINCIPAL_ONLY needs a reason and is shown with it", async () => {
    const business = await f1Case("BUSINESS");
    const consumer = await f1Case("CONSUMER");
    const order = async (id: string) => {
      const b = await readBalance(f.A.user.id, id);
      return b.ok ? [b.value.order, b.value.reason] : b.code;
    };
    expect(await order(business)).toEqual(["BUSINESS", null]);
    expect(await order(consumer)).toEqual(["CONSUMER", null]);

    expect(await setAllocationMode(f.A.user.id, business, { mode: "PRINCIPAL_ONLY", reason: "  " }, "sandbox")).toEqual({ ok: false, code: "INVALID" });
    expect(await setAllocationMode(f.A_w.user.id, business, { mode: "PRINCIPAL_ONLY", reason: "x" }, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await setAllocationMode(f.A.user.id, business, { mode: "PRINCIPAL_ONLY", reason: "Dlužník určil jistinu, věřitel souhlasí (e-mail 20. 11.)" }, "sandbox")).toEqual({ ok: true });
    expect(await order(business)).toEqual(["PRINCIPAL_ONLY", "Dlužník určil jistinu, věřitel souhlasí (e-mail 20. 11.)"]);
    expect(await db.auditLog.count({ where: { action: "payment.allocationMode", entityId: business } })).toBe(1);

    expect(await setAllocationMode(f.A.user.id, business, { mode: "STATUTORY" }, "sandbox")).toEqual({ ok: true });
    expect(await order(business)).toEqual(["BUSINESS", null]);
  });

  it("Platby tab shows the balance, the order and the form; a worker sees no form", async () => {
    const caseId = await f1Case();
    await recordPayment(f.A.user.id, caseId, pay("50000.00", "VS-PAGE"), "sandbox");
    const render = async (userId: string) => {
      sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000) } })).id;
      const html = renderToStaticMarkup(await PaymentsPage({ params: Promise.resolve({ locale: "cs", id: caseId }), searchParams: Promise.resolve({}) }));
      return html.replace(/\s/g, " ");
    };
    const html = await render(f.A.user.id);
    expect(html).toContain("350 000,00 Kč");
    expect(html).toContain("VS-PAGE");
    expect(html).toContain("§ 1932 odst. 1");
    expect(html).toMatch(/<input(?=[^>]*name="externalRef")/);

    await db.caseAssignment.create({ data: { caseId, userId: f.A_w.user.id } });
    const workerHtml = await render(f.A_w.user.id);
    expect(workerHtml).toContain("350 000,00 Kč");
    expect(workerHtml).not.toMatch(/name="externalRef"/);
  });
});
