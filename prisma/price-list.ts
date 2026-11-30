// Price list (v1 spec §9 D1 + D6, Pavel 2026-11-29, excl. VAT). Seeded as TEST in both
// environments: the amounts are Pavel's, APPROVED is his switch. Rows are created once and
// never overwritten, so a reseed keeps an approval.
import type { AppEnvironment, DealType, PrismaClient } from "@prisma/client";

const ENVIRONMENTS: AppEnvironment[] = ["sandbox", "production"];
const VAT_PCT = "21.00";

// code, name, monthly case limit (null = no limit), monthly price (null = individual)
const PLANS: [string, string, number | null, number | null][] = [
  ["FREE", "Free", 1, 0],
  ["START", "Start", 5, 1490],
  ["BUSINESS", "Business", 10, 2490],
  ["PRO", "Pro", 20, 3990],
  ["SCALE", "Scale", 30, 5490],
  ["ENTERPRISE", "Enterprise", null, null],
];

// Version 1 = D1 default (owner pays 1 000 Kč); version 2 = the alternative split 600 + 400.
const SCHEDULES = [
  [{ side: "OWNER", amount: "1000.00", currency: "CZK" }],
  [
    { side: "OWNER", amount: "600.00", currency: "CZK" },
    { side: "COUNTERPARTY", amount: "400.00", currency: "CZK" },
  ],
];
// O1 + O2: FREE gets the reminder and the claim statement; every paid plan gets every SPRAVOVAT document.
// A working draft a plan does not include is a one-off order (B13, Config.d6.documents).
const FREE_DOCS = ["CLAIM_STATEMENT", "REMINDER"];
const PAID_DOCS = [...FREE_DOCS, "PRESUIT_DRAFT", "LAWSUIT_DRAFT", "EVIDENCE_LIST"];

const DEAL_TYPES: DealType[] = ["COLLECT", "SELL"];

export async function seedPriceList(db: PrismaClient) {
  for (const environment of ENVIRONMENTS) {
    for (const [code, name, monthlyCaseLimit, monthly] of PLANS) {
      await db.plan.upsert({
        where: { code_environment: { code, environment } },
        update: {},
        create: {
          code,
          name,
          monthlyCaseLimit,
          priceMonthly: monthly === null ? null : monthly.toFixed(2),
          priceYearly: monthly === null ? null : (monthly * 10).toFixed(2), // annual = 10 × monthly
          vatPct: VAT_PCT,
          trialDays: monthly ? 14 : 0, // trial on self-checkout paid plans only
          includedDocTypes: code === "FREE" ? FREE_DOCS : PAID_DOCS,
          environment,
        },
      });
    }
    for (const dealType of DEAL_TYPES) {
      for (const [i, payers] of SCHEDULES.entries()) {
        await db.feeSchedule.upsert({
          where: { dealType_version_environment: { dealType, version: i + 1, environment } },
          update: {},
          create: { dealType, version: i + 1, environment, payers, vatPct: VAT_PCT, dueDays: 14 },
        });
      }
    }
  }
}
