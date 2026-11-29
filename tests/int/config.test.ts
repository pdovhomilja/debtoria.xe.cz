import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { ConfigMissing, ConfigNotApproved, getConfig } from "@/lib/config";

const d4 = { minManageStage: "LAWSUIT_DRAFTED", allowOnClientInstruction: true, manualAgencyCheck: true };

describe("getConfig", () => {
  it("refuses a TEST row in production", async () => {
    await db.config.create({ data: { key: "d4", environment: "production", status: "TEST", value: d4 } });
    await expect(getConfig("d4", "production")).rejects.toBeInstanceOf(ConfigNotApproved);
  });

  it("returns a TEST row in sandbox", async () => {
    await db.config.create({ data: { key: "d4", environment: "sandbox", status: "TEST", value: d4 } });
    expect(await getConfig("d4", "sandbox")).toEqual(d4);
  });

  it("returns an APPROVED row in production", async () => {
    await db.config.update({
      where: { key_environment: { key: "d4", environment: "production" } },
      data: { status: "APPROVED", value: { ...d4, minManageStage: null } },
    });
    expect(await getConfig("d4", "production")).toEqual({ ...d4, minManageStage: null });
  });

  it("throws ConfigMissing when there is no row for the environment", async () => {
    await db.config.deleteMany({ where: { environment: "sandbox" } });
    await expect(getConfig("d4", "sandbox")).rejects.toBeInstanceOf(ConfigMissing);
  });

  it("rejects a value that does not match the key's shape", async () => {
    await db.config.create({
      data: { key: "d4", environment: "sandbox", status: "TEST", value: { minManageStage: "SOMETIME" } },
    });
    await expect(getConfig("d4", "sandbox")).rejects.toThrow();
  });
});
