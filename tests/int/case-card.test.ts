import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { createFixtures, type Fixtures } from "./fixtures";

// cases.ts reaches the storage provider, which reads lib/env at import; CI sets only DATABASE_URL.
vi.mock("server-only", () => ({}));
const appEnv = vi.hoisted(() => ({
  APP_ENV: "sandbox" as const,
  APP_URL: "https://app.test",
  MINIO_ENDPOINT: "localhost",
  MINIO_PORT: 9,
  MINIO_ACCESS_KEY: "x",
  MINIO_SECRET_KEY: "x",
  MINIO_BUCKET: "x",
}));
vi.mock("@/lib/env", () => ({ env: appEnv }));

const { createDraftCase } = await import("@/lib/services/cases");
const { loadCaseCard } = await import("@/lib/services/case-read");

let f: Fixtures;
let caseId: string;

beforeAll(async () => {
  f = await createFixtures(db);
  const kase = await createDraftCase({
    orgId: f.A.org.id,
    debtor: { type: "INDIVIDUAL", name: "Dlužník A07", countryCode: "CZ" },
    amount: "4321.00",
    currency: "CZK",
  });
  caseId = kase.id;
});

describe("A07 case card", () => {
  it("a case from the old wizard is a legacy case with the owner's OWNER right", async () => {
    const kase = await db.case.findUniqueOrThrow({ where: { id: caseId }, include: { rights: true } });
    expect(kase).toMatchObject({ origin: "LEGACY", manageStage: "LEGACY", debtorKind: "CONSUMER" });
    expect(kase.rights).toEqual([expect.objectContaining({ orgId: f.A.org.id, kind: "OWNER", revokedAt: null })]);
  });

  it("the owner opens it on the card", async () => {
    const card = await loadCaseCard(f.A.user.id, caseId);
    expect(card).toMatchObject({
      ok: true,
      value: {
        overview: { origin: "LEGACY", manageStage: "LEGACY", collectionStatus: "DRAFT", debtorName: "Dlužník A07" },
        items: [{ principal: "4321", currency: "CZK" }],
      },
    });
  });

  it("another firm and an unassigned worker are refused with no case data", async () => {
    expect(await loadCaseCard(f.Z.user.id, caseId)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await loadCaseCard(f.A_w.user.id, caseId)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await loadCaseCard(null, caseId)).toEqual({ ok: false, code: "UNAUTHENTICATED" });
  });
});
