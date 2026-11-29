import { beforeAll, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { withModule } from "@/lib/config";
import { panelSection } from "@/lib/services/panel";
import { createFixtures, type Fixtures } from "./fixtures";

// Row count of every table: a panel visit must not create or change anything
// (cases, fee rows, users, orgs, memberships, …).
async function tableCounts(): Promise<Record<string, number>> {
  const tables = await db.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  const out: Record<string, number> = {};
  for (const { tablename } of tables) {
    const [row] = await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${tablename}"`);
    out[tablename] = Number(row.n);
  }
  return out;
}

async function setModules(value: { manage: boolean; collect: boolean; sell: boolean }) {
  await db.config.upsert({
    where: { key_environment: { key: "modules", environment: "sandbox" } },
    create: { key: "modules", environment: "sandbox", status: "TEST", value },
    update: { value },
  });
}

let f: Fixtures;
let ownCaseIds: string[];

beforeAll(async () => {
  f = await createFixtures(db);
  const mk = (orgId: string, reference: string) =>
    db.case.create({
      data: {
        reference,
        creditorOrgId: orgId,
        debtorId: f.D.id,
        jurisdiction: "CZ",
        language: "CS",
        amount: "100000.00",
        currency: "CZK",
      },
      select: { id: true },
    });
  ownCaseIds = [(await mk(f.A.org.id, "CZ-T01-A1")).id, (await mk(f.A.org.id, "CZ-T01-A2")).id];
  await mk(f.B.org.id, "CZ-T01-B1");
});

describe("T01 one account, three environments, Nabízím/Kupuji", () => {
  it("shows A the same own cases in SPRAVOVAT, VYMÁHAT and both PRODAT views, changing nothing", async () => {
    await setModules({ manage: true, collect: true, sell: true });
    const before = await tableCounts();

    // the four screens A opens in one session: spravovat, vymahat, prodat/nabizim, prodat/kupuji
    const screens = (["manage", "collect", "sell", "sell"] as const).map((m) =>
      panelSection(f.A.org.id, m, "sandbox"),
    );
    const results = await Promise.all(screens);

    for (const r of results) {
      expect(r.enabled).toBe(true);
      expect(r.cases.map((c) => c.id).sort()).toEqual([...ownCaseIds].sort());
    }
    expect(await tableCounts()).toEqual(before);
  });

  it("marks a module switched off in Config.modules as disabled and lists nothing there", async () => {
    await setModules({ manage: true, collect: true, sell: false });
    expect(await panelSection(f.A.org.id, "sell", "sandbox")).toEqual({ enabled: false, cases: [] });
    expect((await panelSection(f.A.org.id, "manage", "sandbox")).enabled).toBe(true);
  });

  it("returns FEATURE_DISABLED from a disabled module's action and changes nothing", async () => {
    await setModules({ manage: true, collect: true, sell: false });
    const before = await tableCounts();

    const result = await withModule("sell", "sandbox", () =>
      db.case.update({ where: { id: ownCaseIds[0] }, data: { description: "should not happen" } }),
    );

    expect(result).toEqual({ ok: false, code: "FEATURE_DISABLED" });
    expect(await tableCounts()).toEqual(before);
    expect((await db.case.findUniqueOrThrow({ where: { id: ownCaseIds[0] } })).description).toBeNull();
  });

  it("runs the action when the module is on", async () => {
    await setModules({ manage: true, collect: true, sell: true });
    const result = await withModule("sell", "sandbox", async () => "done");
    expect(result).toEqual({ ok: true, value: "done" });
  });

  it("treats every module as off when the config is missing or not approved (fails closed)", async () => {
    await db.config.deleteMany({ where: { key: "modules" } });
    expect((await panelSection(f.A.org.id, "manage", "sandbox")).enabled).toBe(false);

    await db.config.create({
      data: { key: "modules", environment: "production", status: "TEST", value: { manage: true, collect: true, sell: true } },
    });
    expect(await withModule("manage", "production", async () => "done")).toEqual({
      ok: false,
      code: "FEATURE_DISABLED",
    });
  });
});
