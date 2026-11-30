import { beforeAll, describe, expect, it } from "vitest";
import type { CaseOrigin } from "@prisma/client";
import { db } from "@/lib/db";
import { purgeExpired } from "@/lib/services/gdpr";
import { createFixtures, type Fixtures } from "./fixtures";

// E06, spec O11 / Config.d7: while retention is null, the old retention sweep may touch legacy cases only.
let f: Fixtures;
let n = 0;

async function closedCase(origin: CaseOrigin, debtorId?: string) {
  const debtor = debtorId ?? (await db.debtor.create({ data: { type: "INDIVIDUAL", name: `Dlužník ${origin} ${++n}`, countryCode: "CZ", email: `d${n}@example.test`, phone: "+420600000000" } })).id;
  const c = await db.case.create({
    data: {
      reference: `CZ-RET-${++n}`,
      ownerOrgId: f.A.org.id,
      debtorId: debtor,
      jurisdiction: "CZ",
      language: "CS",
      amount: "1000.00",
      currency: "CZK",
      status: "CLOSED",
      origin,
      manageStage: origin === "LEGACY" ? "LEGACY" : "PAID",
    },
  });
  // Closed four years ago: past the old three-year cutoff.
  await db.$executeRaw`UPDATE "Case" SET "updatedAt" = now() - interval '4 years' WHERE id = ${c.id}`;
  return { caseId: c.id, debtorId: debtor };
}

const debtorRows = async (ids: string[]) =>
  (await db.$queryRaw<{ h: string }[]>`SELECT md5(string_agg(d::text, '|' ORDER BY d.id)) AS h FROM "Debtor" d WHERE d.id = ANY(${ids})`)[0].h;

beforeAll(async () => {
  f = await createFixtures(db);
});

describe("purgeExpired while Config.d7.retention is null (E06)", () => {
  it("anonymises the old legacy case's debtor and leaves every v1 row alone (0 v1 rows changed)", async () => {
    const legacy = await closedCase("LEGACY");
    const manual = await closedCase("MANUAL");
    const purchased = await closedCase("PURCHASED");
    // A debtor with a legacy case and a v1 case: the v1 case still needs the data.
    const shared = await closedCase("LEGACY");
    await closedCase("MANUAL", shared.debtorId);

    const v1Debtors = [manual.debtorId, purchased.debtorId, shared.debtorId];
    const before = await debtorRows(v1Debtors);

    const result = await purgeExpired();

    expect(result).toEqual({ purged: 1 });
    expect(await debtorRows(v1Debtors)).toBe(before);
    expect(await db.debtor.findUniqueOrThrow({ where: { id: legacy.debtorId } })).toMatchObject({ name: "ERASED", email: null, phone: null });
    expect(await db.caseEvent.count({ where: { type: "retention_purge" } })).toBe(1);
    expect(await db.caseEvent.count({ where: { type: "retention_purge", caseId: legacy.caseId } })).toBe(1);
  });
});
