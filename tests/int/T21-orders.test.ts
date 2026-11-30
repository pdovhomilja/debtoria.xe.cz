import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { F1 } from "@/prisma/f1";
import { seedPriceList } from "@/prisma/price-list";
import { seedDocumentTemplates } from "@/prisma/document-templates";
import { createFixtures, type Fixtures } from "./fixtures";

// T21 (B13 part): one-off document orders. MinIO is the outside boundary: an in-memory bucket stands in.
vi.mock("@/lib/providers/storage", () => ({ storage: { put: async () => undefined } }));
vi.mock("@/lib/env", () => ({ env: { APP_ENV: "sandbox", APP_URL: "https://debtoria.test" } }));

const { createClaimCase, addClaimItem, confirmClaimItem, activateCase } = await import("@/lib/services/claims");
const { generateCaseDocument } = await import("@/lib/services/documents");
const { quoteDocument, orderDocument } = await import("@/lib/services/orders");
const { publishOffer, expressInterest } = await import("@/lib/services/offers");

const ASOF = "2026-11-30";
const LAWSUIT_PRICE = { docType: "LAWSUIT_DRAFT", price: "490.00", currency: "CZK", vatPct: "21.00" };

let f: Fixtures;
type Person = Fixtures["A"];

// F1 confirmed and activated by the person's firm, then moved to PRESUIT_SENT (stand-in until B15),
// the step the lawsuit draft follows.
async function lawsuitReadyCase(p: Person): Promise<string> {
  const created = await createClaimCase(p.user.id, p.org.id, { debtor: F1.debtor, debtorKind: "BUSINESS" }, "sandbox");
  if (!created.ok) throw new Error(created.code);
  for (const inv of F1.invoices) {
    const added = await addClaimItem(p.user.id, created.caseId, { ...inv, sourceId: `${inv.sourceId}-${created.caseId}` }, null, "sandbox");
    if (!added.ok) throw new Error(added.code);
    const confirmed = await confirmClaimItem(p.user.id, added.itemId, "sandbox");
    if (!confirmed.ok) throw new Error(confirmed.code);
  }
  const activated = await activateCase(p.user.id, created.caseId, "sandbox");
  if (!activated.ok) throw new Error(activated.code);
  await db.case.update({ where: { id: created.caseId }, data: { manageStage: "PRESUIT_SENT" } });
  return created.caseId;
}

const lawsuitVersions = (caseId: string) => db.documentVersion.count({ where: { caseId, docType: "lawsuit-draft" } });

let freeCase: string;

beforeAll(async () => {
  f = await createFixtures(db);
  await db.config.createMany({
    data: [
      { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } },
      { key: "d6", environment: "sandbox", status: "TEST", value: { graceDays: 7, packages: [], documents: [LAWSUIT_PRICE] } },
    ],
  });
  await seedPriceList(db);
  await seedDocumentTemplates(db);
  freeCase = await lawsuitReadyCase(f.A); // A has no subscription: FREE
});

describe("T21 one-off document orders (B13)", () => {
  it("FREE: the price is shown first, and generating the lawsuit draft without an order writes nothing", async () => {
    expect(await quoteDocument(f.A.user.id, freeCase, "LAWSUIT_DRAFT", "sandbox")).toEqual({
      ok: true,
      included: false,
      price: { price: "490.00", currency: "CZK", vatPct: "21.00" },
    });
    expect(await generateCaseDocument(f.A.user.id, freeCase, "LAWSUIT_DRAFT", "sandbox", ASOF)).toEqual({
      ok: false,
      code: "ORDER_REQUIRED",
      price: { price: "490.00", currency: "CZK", vatPct: "21.00" },
    });
    expect(await db.order.count()).toBe(0);
    expect(await db.feeCharge.count()).toBe(0);
    expect(await lawsuitVersions(freeCase)).toBe(0);
  });

  it("FREE + order lawsuit draft → one Order, one FeeCharge(ONE_OFF_DOCUMENT) at the price, the document generated", async () => {
    const r = await orderDocument(f.A.user.id, freeCase, "LAWSUIT_DRAFT", "t21-1", "sandbox", ASOF);
    expect(r).toMatchObject({ ok: true, version: 1, orderId: expect.any(String) });

    const orders = await db.order.findMany();
    expect(orders).toHaveLength(1);
    expect(orders[0]).toMatchObject({ orgId: f.A.org.id, kind: "ONE_OFF_DOCUMENT", ref: "LAWSUIT_DRAFT", confirmedById: f.A.user.id, idempotencyKey: "t21-1" });
    expect(orders[0].priceSnapshot).toMatchObject({ caseId: freeCase, price: "490.00", currency: "CZK", vatPct: "21.00" });
    const charges = await db.feeCharge.findMany();
    expect(charges).toHaveLength(1);
    expect(charges[0]).toMatchObject({ kind: "ONE_OFF_DOCUMENT", orderId: orders[0].id, payerOrgId: f.A.org.id, currency: "CZK" });
    expect(charges[0].amount.toFixed(2)).toBe("490.00");
    expect(await lawsuitVersions(freeCase)).toBe(1);
    expect((await db.case.findUniqueOrThrow({ where: { id: freeCase } })).manageStage).toBe("LAWSUIT_DRAFTED");
  });

  it("the same order submitted twice (again, then 5 at once with a new key) → one FeeCharge per key, one document per key", async () => {
    expect(await orderDocument(f.A.user.id, freeCase, "LAWSUIT_DRAFT", "t21-1", "sandbox", ASOF)).toMatchObject({ ok: true, replay: true });
    expect(await db.feeCharge.count()).toBe(1);
    expect(await lawsuitVersions(freeCase)).toBe(1);

    const burst = await Promise.all(Array.from({ length: 5 }, () => orderDocument(f.A.user.id, freeCase, "LAWSUIT_DRAFT", "t21-2", "sandbox", ASOF)));
    expect(burst.every((r) => r.ok)).toBe(true);
    expect(await db.order.count()).toBe(2);
    expect(await db.feeCharge.count()).toBe(2);
    expect(await lawsuitVersions(freeCase)).toBe(2);
  });

  it("a key already used for another case is refused, nothing charged", async () => {
    const other = await db.case.create({
      data: { reference: "CZ-T21-X", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "1.00", currency: "CZK", manageStage: "PRESUIT_SENT" },
      select: { id: true },
    });
    expect(await orderDocument(f.A.user.id, other.id, "LAWSUIT_DRAFT", "t21-1", "sandbox", ASOF)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await db.feeCharge.count()).toBe(2);
  });

  it("START includes the lawsuit draft → generated with 0 Order and 0 FeeCharge", async () => {
    await db.subscription.create({ data: { orgId: f.B.org.id, planCode: "START", period: "MONTH", status: "ACTIVE", currentPeriodEnd: new Date(Date.now() + 30 * 864e5) } });
    const startCase = await lawsuitReadyCase(f.B);
    expect(await quoteDocument(f.B.user.id, startCase, "LAWSUIT_DRAFT", "sandbox")).toEqual({ ok: true, included: true });
    const before = { orders: await db.order.count(), charges: await db.feeCharge.count() };

    expect(await generateCaseDocument(f.B.user.id, startCase, "LAWSUIT_DRAFT", "sandbox", ASOF)).toMatchObject({ ok: true, version: 1 });
    expect(await orderDocument(f.B.user.id, startCase, "LAWSUIT_DRAFT", "t21-start", "sandbox", ASOF)).toMatchObject({ ok: true, version: 2 });
    expect(await lawsuitVersions(startCase)).toBe(2);
    expect({ orders: await db.order.count(), charges: await db.feeCharge.count() }).toEqual(before);
  });

  it("then 'Mám zájem' on an offer → no new FeeCharge of any kind", async () => {
    const offer = await publishOffer(f.A.user.id, freeCase, "SELL", "sandbox");
    if (!offer.ok) throw new Error(offer.code);
    const charges = await db.feeCharge.count();
    expect(await expressInterest(f.B.user.id, f.B.org.id, offer.offerId, "sandbox")).toMatchObject({ ok: true });
    expect(await db.feeCharge.count()).toBe(charges);
  });

  it("a worker of A (assigned to the case) → 403 on the order, nothing written (T03 part)", async () => {
    await db.caseAssignment.create({ data: { caseId: freeCase, userId: f.A_w.user.id } });
    const charges = await db.feeCharge.count();
    expect(await orderDocument(f.A_w.user.id, freeCase, "LAWSUIT_DRAFT", "t21-w", "sandbox", ASOF)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await db.order.count({ where: { idempotencyKey: "t21-w" } })).toBe(0);
    expect(await db.feeCharge.count()).toBe(charges);
  });
});
