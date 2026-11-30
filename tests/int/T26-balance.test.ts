import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { F1 } from "@/prisma/f1";
import { seedPriceList } from "@/prisma/price-list";
import { seedDocumentTemplates } from "@/prisma/document-templates";
import { createFixtures, type Fixtures } from "./fixtures";

const bucket = vi.hoisted(() => new Map<string, Buffer>());
vi.mock("@/lib/providers/storage", () => ({ storage: { put: async (key: string, content: Buffer) => void bucket.set(key, content) } }));
vi.mock("@/lib/env", () => ({ env: { APP_ENV: "sandbox", APP_URL: "https://debtoria.test" } }));
vi.mock("server-only", () => ({}));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { createClaimCase, addClaimItem, confirmClaimItem, activateCase } = await import("@/lib/services/claims");
const { recordPayment, setAllocationMode, readBalance } = await import("@/lib/services/debtor-payments");
const { saveRepoRate, setInterestSettings, readInterest } = await import("@/lib/services/interest");
const { default: PaymentsPage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/platby/page");
const { generateCaseDocument } = await import("@/lib/services/documents");
const { default: RepoRatesPage } = await import("@/app/[locale]/admin/repo-sazby/page");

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
  await seedDocumentTemplates(db);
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
      sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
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

// Invented repo rates, labelled TEST (spec §10: no real rate is seeded without its source).
const H1 = { validFrom: "2026-01-01", ratePct: "3.50", sourceUrl: "https://example.test/TEST-repo-H1-2026" };
const H2 = { validFrom: "2026-07-01", ratePct: "4.00", sourceUrl: "https://example.test/TEST-repo-H2-2026" };
const ASOF = "2026-11-30";

async function interestOf(caseId: string, asOf = ASOF) {
  const r = await readInterest(f.A.user.id, caseId, asOf);
  if (!r.ok) throw new Error(r.code);
  return r.value;
}

describe("T26 late interest (B05)", () => {
  beforeAll(async () => {
    await db.repoRate.deleteMany();
  });

  it("support enters repo rates with their source (audited); others are refused; only 1. 1. or 1. 7.", async () => {
    expect(await saveRepoRate(f.A.user.id, H1, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await saveRepoRate(f.S.user.id, { ...H1, validFrom: "2026-02-01" }, "sandbox")).toEqual({ ok: false, code: "INVALID" });
    expect(await saveRepoRate(f.S.user.id, { ...H1, sourceUrl: "not a url" }, "sandbox")).toEqual({ ok: false, code: "INVALID" });
    expect(await saveRepoRate(f.S.user.id, H1, "sandbox")).toEqual({ ok: true });
    expect(await db.repoRate.count()).toBe(1);
    expect(await db.auditLog.count({ where: { action: "repoRate.save", actorId: f.S.user.id } })).toBe(1);
  });

  it("F1 statutory, 1. 7. row missing → items 2–4 MISSING_REPO_RATE, the balance has no number", async () => {
    const caseId = await f1Case();
    expect(await setInterestSettings(f.A.user.id, caseId, { mode: "STATUTORY", recoveryCosts: false }, "sandbox")).toEqual({ ok: true });
    const v = await interestOf(caseId);
    expect(v.result).toMatchObject({ ok: false, code: "MISSING_REPO_RATE", dates: ["2026-07-01"] });
    expect(v.result.items.map((i) => i.missingRate)).toEqual([null, "2026-07-01", "2026-07-01", "2026-07-01"]);
    expect(await readBalance(f.A.user.id, caseId)).toEqual({ ok: false, code: "MISSING_REPO_RATE", dates: ["2026-07-01"] });
  });

  it("F1 statutory with both rows: item 1 uses the H1 rate, items 2–4 the H2 rate", async () => {
    expect(await saveRepoRate(f.S.user.id, H2, "sandbox")).toEqual({ ok: true });
    const caseId = await f1Case();
    await setInterestSettings(f.A.user.id, caseId, { mode: "STATUTORY", recoveryCosts: false }, "sandbox");
    const v = await interestOf(caseId);
    if (!v.result.ok) throw new Error(v.result.code);
    expect(v.result.items.map((i) => [i.rate?.validFrom, i.rate?.ratePct, i.rate?.source])).toEqual([
      ["2026-01-01", "11.50", H1.sourceUrl],
      ["2026-07-01", "12.00", H2.sourceUrl],
      ["2026-07-01", "12.00", H2.sourceUrl],
      ["2026-07-01", "12.00", H2.sourceUrl],
    ]);
    // 4 852,05 + 4 142,47 + 2 991,78 + 2 071,23 to 30. 11. 2026 (worked by hand).
    expect(v.result.balance.lateInterest).toBe(1_405_753);
  });

  it("a partial payment changes the segment of the oldest item", async () => {
    const caseId = await f1Case();
    await setInterestSettings(f.A.user.id, caseId, { mode: "STATUTORY", recoveryCosts: false }, "sandbox");
    await recordPayment(f.A.user.id, caseId, { paidOn: "2026-08-31", amount: "50000.00", externalRef: "SEG-1" }, "sandbox");
    const v = await interestOf(caseId);
    if (!v.result.ok) throw new Error(v.result.code);
    const seg = v.result.items[0].segments;
    expect(seg.map((s) => [s.from, s.to, s.days])).toEqual([["2026-06-30", "2026-08-31", 63], ["2026-09-01", "2026-11-30", 91]]);
    expect(seg[1].principal).toBeLessThan(seg[0].principal);
  });

  it("§ 3 1 200 Kč per item when ticked for BUSINESS; off for CONSUMER", async () => {
    const business = await f1Case("BUSINESS");
    const consumer = await f1Case("CONSUMER");
    for (const id of [business, consumer]) await setInterestSettings(f.A.user.id, id, { mode: "NONE", recoveryCosts: true }, "sandbox");
    expect((await interestOf(business)).result).toMatchObject({ ok: true, balance: { costs: 480_000 } });
    expect((await interestOf(consumer)).result).toMatchObject({ ok: true, balance: { costs: 0 } });
  });

  it("settings: CONTRACTUAL needs a rate and its source; a worker is refused; the change is audited", async () => {
    const caseId = await f1Case();
    expect(await setInterestSettings(f.A.user.id, caseId, { mode: "CONTRACTUAL", ratePct: "", source: "", recoveryCosts: false }, "sandbox")).toEqual({ ok: false, code: "INVALID" });
    await db.caseAssignment.create({ data: { caseId, userId: f.A_w.user.id } });
    expect(await setInterestSettings(f.A_w.user.id, caseId, { mode: "NONE", recoveryCosts: false }, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await setInterestSettings(f.B.user.id, caseId, { mode: "NONE", recoveryCosts: false }, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await setInterestSettings(f.A.user.id, caseId, { mode: "CONTRACTUAL", ratePct: "10.00", source: "smlouva čl. 5", recoveryCosts: false }, "sandbox")).toEqual({ ok: true });
    const v = await interestOf(caseId);
    expect(v.result.items[0].rate).toMatchObject({ ratePct: "10.00", source: "smlouva čl. 5" });
    expect(await db.auditLog.count({ where: { action: "interest.settings", entityId: caseId } })).toBe(1);
  });

  it("Platby tab shows the rate, its source, the days and the formula; a missing rate is named", async () => {
    const caseId = await f1Case();
    await setInterestSettings(f.A.user.id, caseId, { mode: "STATUTORY", recoveryCosts: false }, "sandbox");
    sessionCookie = (await db.session.create({ data: { userId: f.A.user.id, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
    const render = async () =>
      renderToStaticMarkup(await PaymentsPage({ params: Promise.resolve({ locale: "cs", id: caseId }), searchParams: Promise.resolve({}) })).replace(/\s/g, " ");
    const html = await render();
    expect(html).toContain("11,50 %");
    expect(html).toContain(H1.sourceUrl);
    expect(html).toContain("/ 365");
    expect(html).toMatch(/100 000,00 Kč × 11,50 % × \d+ \/ 365/);

    await db.repoRate.delete({ where: { validFrom: new Date("2026-07-01") } });
    const missing = await render();
    expect(missing).toContain("chybí sazba ČNB k 1. 7. 2026");
    expect(missing).not.toContain("Zbývá uhradit");
    await db.repoRate.create({ data: { ...H2, validFrom: new Date(H2.validFrom), enteredById: f.S.user.id } });
  });

  it("/admin/repo-sazby lists the rows with their source and the form; non-support is redirected", async () => {
    const render = async (userId: string) => {
      sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
      return renderToStaticMarkup(await RepoRatesPage({ params: Promise.resolve({ locale: "cs" }), searchParams: Promise.resolve({}) })).replace(/\s/g, " ");
    };
    const html = await render(f.S.user.id);
    expect(html).toContain(H2.sourceUrl);
    expect(html).toContain("4,00 %");
    expect(html).toMatch(/<input(?=[^>]*name="sourceUrl")/);
    await expect(render(f.A.user.id)).rejects.toMatchObject({ digest: expect.stringContaining("NEXT_REDIRECT") });
  });
});

describe("T26 claim statement = the card (B06)", () => {
  it("F1 statutory with a payment: the statement shows the card's principal, interest, costs, total and method", async () => {
    for (const r of [H1, H2]) await saveRepoRate(f.S.user.id, r, "sandbox");
    const caseId = await f1Case();
    await setInterestSettings(f.A.user.id, caseId, { mode: "STATUTORY", recoveryCosts: true }, "sandbox");
    await recordPayment(f.A.user.id, caseId, { paidOn: "2026-08-31", amount: "50000.00", externalRef: "DOC-1" }, "sandbox");

    // Same day for both sides: the card's default (today in Prague).
    const card = await readBalance(f.A.user.id, caseId);
    const iv = await readInterest(f.A.user.id, caseId);
    if (!card.ok || !iv.ok || !iv.value.result.ok) throw new Error("card has no balance");
    const doc = await generateCaseDocument(f.A.user.id, caseId, "CLAIM_STATEMENT", "sandbox");
    if (!doc.ok) throw new Error(doc.code);
    const v = await db.documentVersion.findUniqueOrThrow({ where: { id: doc.id } });
    const html = bucket.get(v.objectKey)!.toString("utf8").replace(/\s/g, " ");
    const shown = (field: string) => [...html.matchAll(new RegExp(`data-field="${field}">([^<]+)<`, "g"))].map((m) => m[1]);
    const asNumber = (s: string) => s.replace(/[^0-9,]/g, "").replace(",", ".");

    // The four buckets and the total: the statement's printed numbers equal the card's.
    for (const k of ["principal", "lateInterest", "interest", "costs", "total"] as const) {
      expect(shown(k).map(asNumber), k).toEqual([card.value[k]]);
    }
    expect(Number(card.value.lateInterest)).toBeGreaterThan(0);
    expect(Number(card.value.costs)).toBeGreaterThan(0);
    // Per item: the interest the card computes, and the rate and source it used.
    const kc = (h: number) => (h / 100).toFixed(2);
    expect(shown("item-interest").map(asNumber)).toEqual(iv.value.result.items.map((i) => kc(i.interest)));
    for (const i of iv.value.result.items) expect(html).toContain(i.rate!.source);
    expect(html).toContain("Zákonný úrok z prodlení (NV 351/2013 Sb.");
    expect(html).toContain("Rok = 365 dní");
    expect(html).toContain("§ 1932 odst. 1 OZ");
    expect(html).toContain("repo 3,50 % + 8 p. b.");
    expect(html).toContain("repo 4,00 % + 8 p. b.");
  });

  it("statutory with the 1. 7. rate missing → MISSING_FIELDS [interest], no document", async () => {
    await db.repoRate.deleteMany({ where: { validFrom: new Date("2026-07-01T00:00:00Z") } });
    const caseId = await f1Case();
    await setInterestSettings(f.A.user.id, caseId, { mode: "STATUTORY", recoveryCosts: false }, "sandbox");
    expect(await generateCaseDocument(f.A.user.id, caseId, "CLAIM_STATEMENT", "sandbox")).toEqual({ ok: false, code: "MISSING_FIELDS", fields: ["interest"] });
    expect(await db.documentVersion.count({ where: { caseId } })).toBe(0);
  });
});
