import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";

describe("T36 audit of the whole walkthrough", () => {
  it("refuses UPDATE and DELETE of an AuditLog row", async () => {
    const row = await db.auditLog.create({ data: { action: "test.action", entityType: "Test" } });

    await expect(db.$executeRaw`UPDATE "AuditLog" SET action = 'changed' WHERE id = ${row.id}`).rejects.toThrow(
      /append-only/,
    );
    await expect(db.$executeRaw`DELETE FROM "AuditLog" WHERE id = ${row.id}`).rejects.toThrow(/append-only/);
    expect((await db.auditLog.findUniqueOrThrow({ where: { id: row.id } })).action).toBe("test.action");
  });
});
