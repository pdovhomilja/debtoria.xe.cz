import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { fmtMoney } from "@/lib/i18n/format";
import { F1, syntheticInvoicePdf } from "@/prisma/f1";
import { seedPriceList } from "@/prisma/price-list";
import { createFixtures, type Fixtures } from "./fixtures";

// MinIO is the outside boundary: an in-memory bucket stands in for it.
const bucket = vi.hoisted(() => new Map<string, { content: Buffer; contentType: string }>());
vi.mock("@/lib/providers/storage", () => ({
  storage: { put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }) },
}));
vi.mock("@/lib/env", () => ({ env: { APP_ENV: "sandbox", APP_URL: "https://debtoria.test" } }));
vi.mock("server-only", () => ({}));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { createClaimCase, addClaimItem, confirmClaimItem, updateClaimItem, activateCase } = await import("@/lib/services/claims");
const { loadCaseCard } = await import("@/lib/services/case-read");
const { publishOffer } = await import("@/lib/services/offers");
const { default: ItemsStepPage } = await import("@/app/[locale]/(panel)/panel/spravovat/novy/[id]/page");

async function renderItemsStep(userId: string, id: string, searchParams: Record<string, string>): Promise<string> {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
  return renderToStaticMarkup(await ItemsStepPage({ params: Promise.resolve({ locale: "cs", id }), searchParams: Promise.resolve(searchParams) }));
}

const pdf = (sourceId: string) => ({ name: `${sourceId}.pdf`, type: "application/pdf", bytes: syntheticInvoicePdf(sourceId) });

let f: Fixtures;
let caseId: string;

async function counts() {
  const [items, slots, versions, cases] = await Promise.all([
    db.claimItem.count(),
    db.caseSlot.count(),
    db.documentVersion.count(),
    db.case.count(),
  ]);
  return { items, slots, versions, cases };
}

beforeAll(async () => {
  f = await createFixtures(db);
  await db.config.create({ data: { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } } });
  await db.config.create({ data: { key: "d6", environment: "sandbox", status: "TEST", value: { graceDays: 7 } } });
  await seedPriceList(db); // a firm without a subscription is on FREE (TEST, limit 1)
});

describe("T25 four invoices into one case, re-import, one slot", () => {
  it("F1 from four synthetic invoices → one case, four unique items, balance 400 000,00 Kč, one CaseSlot", async () => {
    const created = await createClaimCase(f.A.user.id, f.A.org.id, { debtor: F1.debtor, debtorKind: F1.debtorKind }, "sandbox");
    if (!created.ok) throw new Error(created.code);
    caseId = created.caseId;

    for (const inv of F1.invoices) {
      const added = await addClaimItem(f.A.user.id, caseId, inv, pdf(inv.sourceId), "sandbox");
      if (!added.ok) throw new Error(added.code);
      // Not confirmed yet: activation must wait for the user's confirmation of every item.
      if (inv === F1.invoices[0]) expect(await activateCase(f.A.user.id, caseId, "sandbox")).toEqual({ ok: false, code: "ITEMS_NOT_CONFIRMED" });
      expect(await confirmClaimItem(f.A.user.id, added.itemId, "sandbox")).toEqual({ ok: true });
    }
    const activated = await activateCase(f.A.user.id, caseId, "sandbox");
    expect(activated.ok).toBe(true);

    const card = await loadCaseCard(f.A.user.id, caseId);
    if (!card.ok) throw new Error(card.code);
    expect(card.value.overview.manageStage).toBe("ACTIVE");
    expect(card.value.overview.debtorKind).toBe("BUSINESS");
    expect(card.value.items.map((i) => i.sourceId)).toEqual(F1.invoices.map((i) => i.sourceId));
    expect(fmtMoney(card.value.overview.amount, card.value.overview.currency, "cs").replace(/\s/g, " ")).toBe("400 000,00 Kč");
    expect(await counts()).toEqual({ items: 4, slots: 1, versions: 4, cases: 1 });

    // Each item points at its invoice PDF, kept as an OWNER_ONLY version.
    const items = await db.claimItem.findMany({ where: { caseId }, select: { evidenceId: true } });
    const versions = await db.documentVersion.findMany({ where: { id: { in: items.map((i) => i.evidenceId!) } }, select: { visibility: true, docType: true } });
    expect(versions).toEqual(Array(4).fill({ visibility: "OWNER_ONLY", docType: "invoice" }));

    const slot = await db.caseSlot.findUniqueOrThrow({ where: { caseId } });
    expect(slot.orgId).toBe(f.A.org.id);
    expect(slot.period).toMatch(/^\d{4}-\d{2}$/);
    // A second activation is a replay: same slot, nothing new.
    expect(await activateCase(f.A.user.id, caseId, "sandbox")).toEqual(activated);
    expect(await db.caseSlot.count()).toBe(1);
  });

  it("entering invoice #2 again → 'already in case X' with the existing item to update; still four items and one slot", async () => {
    const before = await counts();
    const inv = F1.invoices[1];
    const again = await addClaimItem(f.A.user.id, caseId, inv, pdf(inv.sourceId), "sandbox");
    const reference = (await db.case.findUniqueOrThrow({ where: { id: caseId } })).reference;
    const existing = await db.claimItem.findFirstOrThrow({ where: { sourceId: inv.sourceId } });
    expect(again).toEqual({ ok: false, code: "DUPLICATE", existing: { itemId: existing.id, caseId, reference } });
    expect(await counts()).toEqual(before);

    // The wizard says where the invoice already is and offers the update form, filled with its values.
    const html = await renderItemsStep(f.A.user.id, caseId, { dup: existing.id });
    expect(html).toContain(`je už evidována v případu ${reference}`);
    expect(html).toMatch(new RegExp(`name="itemId"[^>]*value="${existing.id}"|value="${existing.id}"[^>]*name="itemId"`));
    expect(html).toContain("Opravit a potvrdit");

    // The offered update changes the item in place.
    expect(await updateClaimItem(f.A.user.id, existing.id, { ...inv, principal: "100000.00", description: "opraveno" }, "sandbox")).toEqual({ ok: true });
    expect(await counts()).toEqual(before);
    expect((await db.claimItem.findUniqueOrThrow({ where: { id: existing.id } })).description).toBe("opraveno");
  });

  it("another file with the same source ID, even in a new draft case → the same warning, no new item, file or slot", async () => {
    const other = await createClaimCase(f.A.user.id, f.A.org.id, { debtor: F1.debtor, debtorKind: F1.debtorKind }, "sandbox");
    if (!other.ok) throw new Error(other.code);
    const before = await counts();
    const inv = F1.invoices[1];
    const res = await addClaimItem(f.A.user.id, other.caseId, { ...inv, principal: "99999.00" }, pdf("jiny-soubor"), "sandbox");
    expect(res).toMatchObject({ ok: false, code: "DUPLICATE", existing: { caseId } });
    expect(await counts()).toEqual(before);
  });

  it("another firm may record the same invoice number: the key is per owner", async () => {
    const created = await createClaimCase(f.B.user.id, f.B.org.id, { debtor: F1.debtor, debtorKind: F1.debtorKind }, "sandbox");
    if (!created.ok) throw new Error(created.code);
    const inv = F1.invoices[1];
    expect((await addClaimItem(f.B.user.id, created.caseId, inv, pdf(inv.sourceId), "sandbox")).ok).toBe(true);
  });

  it("moving the case to VYMÁHAT (offer draft, then published) → still one slot", async () => {
    const slots = await db.caseSlot.count({ where: { orgId: f.A.org.id } });
    await db.offer.create({ data: { caseId, type: "COLLECT", status: "DRAFT", summary: {}, evidenceLevel: "CLAIMED", publishedById: f.A.user.id } });
    // D4 (C01): the case is ACTIVE, so the owner's recorded instruction lets it in.
    await db.config.create({ data: { key: "d4", environment: "sandbox", status: "TEST", value: { minManageStage: "LAWSUIT_DRAFTED", allowOnClientInstruction: true, manualAgencyCheck: true } } });
    expect((await publishOffer(f.A.user.id, caseId, "COLLECT", "sandbox", { clientInstruction: true })).ok).toBe(true);
    expect(await db.caseSlot.count({ where: { orgId: f.A.org.id } })).toBe(slots);
    expect(slots).toBe(1);
  });

  it("refuses another firm, and a worker not assigned to the case", async () => {
    const inv = { ...F1.invoices[0], sourceId: "F1-X-1" };
    expect(await addClaimItem(f.Z.user.id, caseId, inv, pdf("x"), "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await addClaimItem(f.A_w.user.id, caseId, inv, pdf("x"), "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await createClaimCase(f.A_w.user.id, f.A.org.id, { debtor: F1.debtor, debtorKind: F1.debtorKind }, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await activateCase(f.Z.user.id, caseId, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
  });

  it("a CaseSlot is never deleted or changed", async () => {
    await expect(db.caseSlot.deleteMany({ where: { caseId } })).rejects.toThrow(/append-only|never/i);
    await expect(db.caseSlot.updateMany({ where: { caseId }, data: { period: "2000-01" } })).rejects.toThrow(/append-only|never/i);
  });
});

// A draft case of one confirmed item, ready to activate.
async function readyDraft(userId: string, orgId: string, sourceId: string): Promise<string> {
  const created = await createClaimCase(userId, orgId, { debtor: F1.debtor, debtorKind: F1.debtorKind }, "sandbox");
  if (!created.ok) throw new Error(created.code);
  const added = await addClaimItem(userId, created.caseId, { ...F1.invoices[0], sourceId }, pdf(sourceId), "sandbox");
  if (!added.ok) throw new Error(added.code);
  expect(await confirmClaimItem(userId, added.itemId, "sandbox")).toEqual({ ok: true });
  return created.caseId;
}

describe("T25 slot: the monthly case limit", () => {
  it("on a TEST plan with limit 1: the first activation is OK, the second → CASE_LIMIT_REACHED and the case stays DRAFT", async () => {
    await db.plan.create({ data: { code: "T25", name: "Test 1", monthlyCaseLimit: 1, priceMonthly: "1.00", priceYearly: "10.00", vatPct: "21.00", trialDays: 0, includedDocTypes: [], environment: "sandbox" } });
    await db.subscription.create({ data: { orgId: f.C.org.id, planCode: "T25", period: "MONTH", status: "ACTIVE", currentPeriodEnd: new Date(Date.now() + 10 * 86_400_000) } });

    const first = await readyDraft(f.C.user.id, f.C.org.id, "T25-C-1");
    expect((await activateCase(f.C.user.id, first, "sandbox")).ok).toBe(true);

    const second = await readyDraft(f.C.user.id, f.C.org.id, "T25-C-2");
    expect(await activateCase(f.C.user.id, second, "sandbox")).toEqual({ ok: false, code: "CASE_LIMIT_REACHED" });
    expect((await db.case.findUniqueOrThrow({ where: { id: second } })).manageStage).toBe("DRAFT");
    expect(await db.caseSlot.count({ where: { orgId: f.C.org.id } })).toBe(1);

    // Archiving the first case does not free its slot.
    await db.case.update({ where: { id: first }, data: { manageStage: "WRITTEN_OFF", status: "CLOSED" } });
    expect(await activateCase(f.C.user.id, second, "sandbox")).toEqual({ ok: false, code: "CASE_LIMIT_REACHED" });

    // The wizard says why and points at the plan picker.
    const html = await renderItemsStep(f.C.user.id, second, { result: "CASE_LIMIT_REACHED" });
    expect(html).toContain("měsíční limit");
    expect(html).toContain('href="/cs/panel/tarif"');
  });

  it("a slot used last month does not count: the first activation in the new Prague month is OK", async () => {
    const third = await readyDraft(f.C.user.id, f.C.org.id, "T25-C-3");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const nextMonth = new Date();
      nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1, 15);
      vi.setSystemTime(nextMonth);
      // the paid period runs on: move it past the new date too
      await db.subscription.update({ where: { orgId: f.C.org.id }, data: { currentPeriodEnd: new Date(nextMonth.getTime() + 10 * 86_400_000) } });
      expect((await activateCase(f.C.user.id, third, "sandbox")).ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("two activations at once on the last free slot → exactly one wins", async () => {
    const [a, b] = [await readyDraft(f.Z.user.id, f.Z.org.id, "T25-Z-1"), await readyDraft(f.Z.user.id, f.Z.org.id, "T25-Z-2")];
    const results = await Promise.all([activateCase(f.Z.user.id, a, "sandbox"), activateCase(f.Z.user.id, b, "sandbox")]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, code: "CASE_LIMIT_REACHED" }]);
    expect(await db.caseSlot.count({ where: { orgId: f.Z.org.id } })).toBe(1);
  });

  it("no plan rows for the environment → NO_PLAN, nothing activated", async () => {
    const draft = await readyDraft(f.L.user.id, f.L.org.id, "T25-L-1");
    await db.plan.delete({ where: { code_environment: { code: "FREE", environment: "sandbox" } } });
    try {
      expect(await activateCase(f.L.user.id, draft, "sandbox")).toEqual({ ok: false, code: "NO_PLAN" });
      expect(await db.caseSlot.count({ where: { orgId: f.L.org.id } })).toBe(0);
    } finally {
      await seedPriceList(db);
    }
  });
});
