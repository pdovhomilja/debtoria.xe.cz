import type { PrismaClient } from "@prisma/client";
import { createFixtures, type Fixtures } from "./fixtures";

// Shared by the A12 channel tests: case F1 of A with a published SELL offer and one channel each for
// B, C and agency X (via "Mám zájem"). U1 for a pair is a raw AccessGrant row until A13 builds the flow.
// Test files mock env: vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv })).

export const appEnv = {
  APP_ENV: "sandbox" as const,
  APP_URL: "https://app.test",
  MINIO_ENDPOINT: "localhost",
  MINIO_PORT: 9,
  MINIO_USE_SSL: false,
  MINIO_ACCESS_KEY: "x",
  MINIO_SECRET_KEY: "x",
  MINIO_BUCKET: "x",
};

export type ChannelWorld = {
  f: Fixtures;
  caseId: string;
  offerId: string;
  channel: { B: string; C: string; X: string };
};

export async function channelWorld(db: PrismaClient): Promise<ChannelWorld> {
  const { publishOffer, expressInterest } = await import("@/lib/services/offers");
  const f = await createFixtures(db);
  await db.config.create({ data: { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } } });
  const kase = await db.case.create({
    data: { reference: "CZ-A12-F1", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "400000.00", currency: "CZK" },
    select: { id: true },
  });
  const offer = await publishOffer(f.A.user.id, kase.id, "SELL", "sandbox");
  if (!offer.ok) throw new Error(offer.code);
  const open = async (who: "B" | "C" | "X") => {
    const r = await expressInterest(f[who].user.id, f[who].org.id, offer.offerId, "sandbox");
    if (!r.ok) throw new Error(r.code);
    return r.channelId;
  };
  return { f, caseId: kase.id, offerId: offer.offerId, channel: { B: await open("B"), C: await open("C"), X: await open("X") } };
}

// An effective U1 grant for the pair (both sides signed, not expired, not revoked).
export async function grantU1(db: PrismaClient, w: ChannelWorld, granteeOrgId: string, validUntil = new Date(Date.now() + 2 * 86_400_000)) {
  return db.accessGrant.create({
    data: {
      offerId: w.offerId,
      granteeOrgId,
      purpose: "posouzení",
      validUntil,
      ownerApprovedById: w.f.A.user.id,
      ownerApprovedAt: new Date(),
      granteeAcceptedAt: new Date(),
      termsVersion: "test@1",
    },
  });
}

// A redacted, shareable version of a document of the case, as A14 produces it once support approved it.
export async function sharedDoc(db: PrismaClient, w: ChannelWorld, version: number, visibility: "SHARED_REDACTED" | "OWNER_ONLY" = "SHARED_REDACTED") {
  return db.documentVersion.create({
    data: {
      caseId: w.caseId,
      docType: "INVOICE",
      version,
      authorUserId: w.f.A.user.id,
      authorRole: "OWNER",
      purpose: "test",
      visibility,
      origin: visibility === "SHARED_REDACTED" ? "REDACTED_FLATTENED" : "UPLOADED",
      reviewedAt: visibility === "SHARED_REDACTED" ? new Date() : null, // approved by support (A14)
      objectKey: `cases/${w.caseId}/v${version}.pdf`,
      sha256: "0".repeat(64),
    },
    select: { id: true },
  });
}
