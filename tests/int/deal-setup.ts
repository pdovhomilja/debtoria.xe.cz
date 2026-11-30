import type { PrismaClient } from "@prisma/client";
import { seedPriceList } from "@/prisma/price-list";
import { channelWorld, sharedDoc, type ChannelWorld } from "./channel-setup";

// Shared by the A15 deal tests: the A12 channel world (F1 of A, SELL offer, channels of B, C, X), the
// seeded price list, D1 (fee schedule version 1 = owner pays) and D3 (parties revealed at U2), and two
// documents of F1 for the package and the attachments.
// Test files mock env like the channel tests: vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv })).

export type DealWorld = ChannelWorld & { doc1: string; doc2: string };

export async function dealWorld(db: PrismaClient): Promise<DealWorld> {
  const w = await channelWorld(db);
  await seedPriceList(db);
  await db.config.createMany({
    data: [
      { key: "d1", environment: "sandbox", status: "TEST", value: { feeScheduleVersion: { COLLECT: 1, SELL: 1 } } },
      { key: "d3", environment: "sandbox", status: "TEST", value: { u1MaxDays: 14, revealPartiesAt: "U2_CONFIRMATION", handoverPackage: "LISTED_DOCS_ONLY" } },
    ],
  });
  const doc1 = (await sharedDoc(db, w, 1)).id;
  const doc2 = (await sharedDoc(db, w, 2)).id;
  return { ...w, doc1, doc2 };
}

export async function setD1(db: PrismaClient, sell: number) {
  await db.config.update({
    where: { key_environment: { key: "d1", environment: "sandbox" } },
    data: { value: { feeScheduleVersion: { COLLECT: 1, SELL: sell } } },
  });
}

// A deal on any case: the owner publishes a COLLECT offer, the counterparty clicks "Mám zájem" and
// proposes terms. Returns the first version (for tests that only need something to approve).
// C01: only an approved agency sees a COLLECT offer, so the counterparty's firm becomes one, and the
// owner publishes with a recorded client instruction, which passes the seeded D4 rule at any stage.
export async function dealOnCase(db: PrismaClient, caseId: string, owner: { user: { id: string } }, cp: { user: { id: string }; org: { id: string } }) {
  const { publishOffer, expressInterest } = await import("@/lib/services/offers");
  const { proposeTerms } = await import("@/lib/services/deals");
  const value = { feeScheduleVersion: { COLLECT: 1, SELL: 1 } };
  await db.config.upsert({ where: { key_environment: { key: "modules", environment: "sandbox" } }, update: {}, create: { key: "modules", environment: "sandbox", value: { manage: true, collect: true, sell: true } } });
  await db.config.upsert({ where: { key_environment: { key: "d1", environment: "sandbox" } }, update: {}, create: { key: "d1", environment: "sandbox", value } });
  const d4 = { minManageStage: "LAWSUIT_DRAFTED", allowOnClientInstruction: true, manualAgencyCheck: true };
  await db.config.upsert({ where: { key_environment: { key: "d4", environment: "sandbox" } }, update: {}, create: { key: "d4", environment: "sandbox", value: d4 } });
  await db.agency.upsert({ where: { organizationId: cp.org.id }, update: {}, create: { organizationId: cp.org.id, status: "approved" } });
  await seedPriceList(db);
  const offer = await publishOffer(owner.user.id, caseId, "COLLECT", "sandbox", { clientInstruction: true });
  if (!offer.ok) throw new Error(offer.code);
  const ch = await expressInterest(cp.user.id, cp.org.id, offer.offerId, "sandbox");
  if (!ch.ok) throw new Error(ch.code);
  const p = await proposeTerms(cp.user.id, cp.org.id, ch.channelId, { commissionPct: "20" }, "sandbox");
  if (!p.ok) throw new Error(p.code);
  return p.versionId;
}
