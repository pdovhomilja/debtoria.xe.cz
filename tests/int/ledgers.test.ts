import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { seedPriceList } from "@/prisma/price-list";
import { ledgerOverview } from "@/lib/services/ledger";
import { createFixtures } from "./fixtures";

let f: Awaited<ReturnType<typeof createFixtures>>;

beforeAll(async () => {
  f = await createFixtures(db);
});

const charge = (dealId: string, payerOrgId: string) =>
  db.feeCharge.create({
    data: { kind: "TRANSACTION", dealId, payerOrgId, amount: "1000.00", currency: "CZK", vatPct: "21.00" },
  });

describe("fee ledgers (A10)", () => {
  it("refuses a second FeeCharge for the same deal and payer", async () => {
    await charge("deal-1", f.A.org.id);
    await expect(charge("deal-1", f.A.org.id)).rejects.toThrow(/Unique constraint/);
    // another payer on the same deal is a separate charge (600 + 400 schedule)
    await charge("deal-1", f.B.org.id);
    expect(await db.feeCharge.count({ where: { dealId: "deal-1" } })).toBe(2);
  });

  it("refuses UPDATE and DELETE of fee charges, fee payments and fee corrections", async () => {
    const fc = await charge("deal-2", f.A.org.id);
    const pay = await db.feePayment.create({
      data: { feeChargeId: fc.id, amount: "1000.00", providerEventId: "evt-1" },
    });
    const corr = await db.feeCorrection.create({
      data: { feeChargeId: fc.id, amount: "-1000.00", reason: "storno", byUserId: f.S.user.id, idempotencyKey: "k-1" },
    });

    for (const [table, id] of [
      ["FeeCharge", fc.id],
      ["FeePayment", pay.id],
      ["FeeCorrection", corr.id],
    ]) {
      await expect(db.$executeRawUnsafe(`UPDATE "${table}" SET amount = 1 WHERE id = $1`, id)).rejects.toThrow(
        /append-only/,
      );
      await expect(db.$executeRawUnsafe(`DELETE FROM "${table}" WHERE id = $1`, id)).rejects.toThrow(/append-only/);
    }
    expect((await db.feeCharge.findUniqueOrThrow({ where: { id: fc.id } })).amount.toFixed(2)).toBe("1000.00");
  });

  it("lets a purchase price be confirmed once by each side but never changed or deleted", async () => {
    const pp = await db.purchasePriceRecord.create({ data: { dealId: "deal-3", amount: "250000.00", currency: "CZK" } });

    await db.$executeRaw`UPDATE "PurchasePriceRecord" SET "sellerConfirmedAt" = now() WHERE id = ${pp.id}`;
    await expect(
      db.$executeRaw`UPDATE "PurchasePriceRecord" SET "sellerConfirmedAt" = now() + interval '1 day' WHERE id = ${pp.id}`,
    ).rejects.toThrow(/append-only/);
    await expect(db.$executeRaw`UPDATE "PurchasePriceRecord" SET amount = 1 WHERE id = ${pp.id}`).rejects.toThrow(
      /append-only/,
    );
    await expect(db.$executeRaw`DELETE FROM "PurchasePriceRecord" WHERE id = ${pp.id}`).rejects.toThrow(/append-only/);
  });

  it("seeds Daniel's plans, FREE and both fee schedules as TEST, idempotently", async () => {
    await seedPriceList(db);
    const once = [await db.plan.count(), await db.feeSchedule.count()];
    await seedPriceList(db);
    expect([await db.plan.count(), await db.feeSchedule.count()]).toEqual(once);
    expect(once).toEqual([12, 8]); // 6 plans and 4 schedules, per environment

    const plans = await db.plan.findMany({ where: { environment: "sandbox" }, orderBy: { trialDays: "asc" } });
    const byCode = Object.fromEntries(plans.map((p) => [p.code, p]));
    expect(Object.keys(byCode).sort()).toEqual(["BUSINESS", "ENTERPRISE", "FREE", "PRO", "SCALE", "START"]);
    expect(byCode.START).toMatchObject({ monthlyCaseLimit: 5, trialDays: 14, status: "TEST" });
    expect(byCode.START.priceMonthly?.toFixed(2)).toBe("1490.00");
    expect(byCode.START.priceYearly?.toFixed(2)).toBe("14900.00");
    expect(byCode.SCALE.priceMonthly?.toFixed(2)).toBe("5490.00");
    expect(byCode.FREE).toMatchObject({ monthlyCaseLimit: 1, trialDays: 0 });
    expect(byCode.ENTERPRISE).toMatchObject({ monthlyCaseLimit: null, priceMonthly: null });
    expect(await db.plan.count({ where: { status: { not: "TEST" } } })).toBe(0);

    const schedules = await db.feeSchedule.findMany({
      where: { environment: "sandbox", dealType: "COLLECT" },
      orderBy: { version: "asc" },
    });
    expect(schedules.map((s) => s.payers)).toEqual([
      [{ side: "OWNER", amount: "1000.00", currency: "CZK" }],
      [
        { side: "OWNER", amount: "600.00", currency: "CZK" },
        { side: "COUNTERPARTY", amount: "400.00", currency: "CZK" },
      ],
    ]);
  });

  it("does not undo an approval when the seed runs again", async () => {
    await db.plan.update({
      where: { code_environment: { code: "START", environment: "production" } },
      data: { status: "APPROVED" },
    });
    await seedPriceList(db);
    expect(
      (await db.plan.findUniqueOrThrow({ where: { code_environment: { code: "START", environment: "production" } } }))
        .status,
    ).toBe("APPROVED");
  });

  // Rows so far in this file: deal-1 2 × 1 000 (A, B), deal-2 1 000 + payment 1 000 + correction −1 000,
  // deal-3 purchase price 250 000 confirmed by the seller only.
  it("keeps the four ledgers apart in the control overview, with counts and sums per kind", async () => {
    const order = await db.order.create({
      data: {
        orgId: f.A.org.id,
        kind: "PACKAGE",
        ref: "SMS10",
        priceSnapshot: { amount: "490.00" },
        confirmedById: f.A.user.id,
        confirmedAt: new Date(),
        idempotencyKey: "order-1",
      },
    });
    await db.feeCharge.create({
      data: { kind: "PACKAGE", orderId: order.id, payerOrgId: f.A.org.id, amount: "490.00", currency: "CZK", vatPct: "21.00" },
    });
    const c = await db.case.create({
      data: { reference: "A10-1", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "400000.00", currency: "CZK" },
    });
    await db.payment.create({ data: { caseId: c.id, amount: "50000.00", currency: "CZK", method: "bank" } });

    expect(await ledgerOverview()).toEqual({
      feeCharges: [
        { kind: "PACKAGE", currency: "CZK", count: 1, sum: "490.00" },
        { kind: "TRANSACTION", currency: "CZK", count: 3, sum: "3000.00" },
      ],
      feeCorrections: [{ kind: "TRANSACTION", currency: "CZK", count: 1, sum: "-1000.00" }],
      feePayments: [{ kind: "TRANSACTION", currency: "CZK", count: 1, sum: "1000.00" }],
      purchasePrices: [{ kind: "UNCONFIRMED", currency: "CZK", count: 1, sum: "250000.00" }],
      debtorPayments: [{ kind: "PENDING", currency: "CZK", count: 1, sum: "50000.00" }],
    });
  });
});
