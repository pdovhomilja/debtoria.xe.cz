import { describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { createFixtures, PEOPLE } from "./fixtures";

describe("integration harness", () => {
  it("creates every fixture and finds it again", async () => {
    // each file starts on truncated tables, whatever ran before it
    expect(await db.user.count()).toBe(0);
    const f = await createFixtures(db);

    for (const key of PEOPLE) {
      const user = await db.user.findUniqueOrThrow({
        where: { id: f[key].user.id },
        include: { memberships: true, kyc: true },
      });
      expect(user.email).toBe(f[key].user.email);
      expect(user.memberships.map((m) => m.organizationId)).toEqual([f[key].org.id]);
    }

    expect(f.A_w.org.id).toBe(f.A.org.id);
    expect(new Set(PEOPLE.filter((k) => k !== "A_w").map((k) => f[k].org.id)).size).toBe(PEOPLE.length - 1);

    const kyc = async (key: (typeof PEOPLE)[number]) =>
      (await db.kycVerification.findUnique({ where: { userId: f[key].user.id } }))?.status;
    expect(await kyc("A")).toBe("VERIFIED");
    expect(await kyc("B")).toBe("VERIFIED");
    expect(await kyc("A_unverified")).toBe("NOT_STARTED");
    expect(await kyc("B_unverified")).toBe("NOT_STARTED");
    expect(await kyc("A_suspended")).toBe("SUSPENDED");
    expect(await kyc("B_suspended")).toBe("SUSPENDED");

    const agency = async (key: "X" | "Y" | "X0") =>
      (await db.agency.findUniqueOrThrow({ where: { organizationId: f[key].org.id } })).status;
    expect(await agency("X")).toBe("approved");
    expect(await agency("Y")).toBe("approved");
    expect(await agency("X0")).toBe("pending");

    expect((await db.user.findUniqueOrThrow({ where: { id: f.S.user.id } })).role).toBe("SUPPORT");
    expect((await db.debtor.findUniqueOrThrow({ where: { id: f.D.id } })).name).toBe(f.D.name);
  });
});
