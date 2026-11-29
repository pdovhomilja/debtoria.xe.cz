import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { withAudit } from "@/lib/audit";
import { createFixtures } from "./fixtures";

describe("T36 audit of the whole walkthrough", () => {
  it("refuses UPDATE and DELETE of an AuditLog row", async () => {
    const row = await db.auditLog.create({ data: { action: "test.action", entityType: "Test" } });

    await expect(db.$executeRaw`UPDATE "AuditLog" SET action = 'changed' WHERE id = ${row.id}`).rejects.toThrow(
      /append-only/,
    );
    await expect(db.$executeRaw`DELETE FROM "AuditLog" WHERE id = ${row.id}`).rejects.toThrow(/append-only/);
    expect((await db.auditLog.findUniqueOrThrow({ where: { id: row.id } })).action).toBe("test.action");
  });

  // A stand-in service action: one business row plus its audit row.
  const createOrg = (legalName: string) =>
    withAudit(async (tx) => {
      const org = await tx.organization.create({
        data: { type: "COMPANY", legalName, countryCode: "CZ" },
      });
      return {
        result: org,
        audit: {
          action: "org.created",
          entityType: "Organization",
          entityId: org.id,
          actingForOrgId: org.id,
          reason: "test",
          environment: "sandbox" as const,
        },
      };
    });

  it("writes the action and its audit row together", async () => {
    const org = await createOrg("Audit OK s.r.o.");

    const row = await db.auditLog.findFirstOrThrow({ where: { entityId: org.id } });
    expect(row).toMatchObject({
      action: "org.created",
      entityType: "Organization",
      actingForOrgId: org.id,
      reason: "test",
      environment: "sandbox",
    });
  });

  it("leaves no business row behind when the audit insert fails", async () => {
    await db.$executeRawUnsafe(`
      CREATE FUNCTION "test_fail_audit"() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'forced audit failure'; END; $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(
      `CREATE TRIGGER "test_fail_audit" BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION "test_fail_audit"()`,
    );
    try {
      await expect(createOrg("Audit FAIL s.r.o.")).rejects.toThrow(/forced audit failure/);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER "test_fail_audit" ON "AuditLog"`);
      await db.$executeRawUnsafe(`DROP FUNCTION "test_fail_audit"()`);
    }

    expect(await db.organization.count({ where: { legalName: "Audit FAIL s.r.o." } })).toBe(0);
  });

  it("keeps debtor name and e-mail out of the audit row (sentinel check)", async () => {
    const { A, D } = await createFixtures(db);
    const debtor = await db.debtor.findUniqueOrThrow({ where: { id: D.id } });

    await withAudit(async (tx) => {
      await tx.debtor.update({ where: { id: D.id }, data: { phone: "+420 777 000 111" } });
      return {
        result: null,
        audit: {
          actorId: A.user.id,
          action: "debtor.contact_changed",
          entityType: "Debtor",
          entityId: D.id,
          actingForOrgId: A.org.id,
          metadata: { debtorId: D.id, fields: ["phone"] },
          environment: "sandbox",
        },
      };
    });

    const rows = await db.auditLog.findMany({ where: { entityId: D.id } });
    expect(rows).toHaveLength(1);
    const dump = JSON.stringify(rows);
    for (const sentinel of [debtor.name, debtor.email!, "+420 777 000 111"]) {
      expect(dump).not.toContain(sentinel);
    }
  });
});
