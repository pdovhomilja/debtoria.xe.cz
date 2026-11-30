import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { FakeBillingProvider } from "@/lib/providers/fakes/billing";
import { dealOnCase, dealWorld, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
// The handover stores the signed mandate contract (C03): an in-memory bucket stands in for MinIO.
vi.mock("@/lib/providers/storage", () => {
  const bucket = new Map<string, { content: Buffer; contentType: string }>();
  return { storage: { put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }), get: async (key: string) => bucket.get(key)! } };
});

const { publishOffer, readOffer, expressInterest } = await import("@/lib/services/offers");
const { approveDeal, confirmDeal, proposeTerms } = await import("@/lib/services/deals");
const { runHandover } = await import("@/lib/services/handover");

// D4 seeded default (spec §9, O8): the lawsuit working draft, or a recorded client instruction.
const D4 = { minManageStage: "LAWSUIT_DRAFTED", allowOnClientInstruction: true, manualAgencyCheck: true };
const D2 = { bindingMoment: "SECOND_APPROVAL", feePaidBeforeU3: false, purchasePriceBeforeU3: true, contractSignature: "SANDBOX_QES", completionVerifiedBy: "SUPPORT" };
const d4Key = { key_environment: { key: "d4", environment: "sandbox" as const } };

let w: DealWorld;
let n = 0;

beforeAll(async () => {
  w = await dealWorld(db);
  await db.config.createMany({
    data: [
      { key: "d2", environment: "sandbox", status: "TEST", value: D2 },
      { key: "d4", environment: "sandbox", status: "TEST", value: D4 },
    ],
  });
});

const setD4 = (value: object) => db.config.update({ where: d4Key, data: { value } });
const freshCase = (manageStage: "ACTIVE" | "LAWSUIT_DRAFTED" = "ACTIVE") =>
  db.case.create({
    data: { reference: `CZ-T05-${++n}`, ownerOrgId: w.f.A.org.id, debtorId: w.f.D.id, jurisdiction: "CZ", language: "CS", amount: "1000.00", currency: "CZK", manageStage },
    select: { id: true },
  });

// A COLLECT deal of A with the approved agency X, agreed by both sides (A16), published with the client instruction.
async function agreedWithX(caseId: string) {
  const { f } = w;
  const versionId = await dealOnCase(db, caseId, f.A, f.X);
  expect(await approveDeal(f.A.user.id, f.A.org.id, versionId, "sandbox")).toMatchObject({ ok: true });
  const agreed = await confirmDeal(f.X.user.id, f.X.org.id, versionId, `t05-${caseId}`, "sandbox");
  if (!agreed.ok) throw new Error(agreed.code);
  return agreed.dealId;
}

describe("T05 agency entry and case phase", () => {
  it("before the minimum stage, without an instruction, A cannot publish the COLLECT offer (ENTRY_RULE)", async () => {
    await setD4(D4);
    const kase = await freshCase("ACTIVE");
    expect(await publishOffer(w.f.A.user.id, kase.id, "COLLECT", "sandbox")).toEqual({ ok: false, code: "ENTRY_RULE" });
    expect(await db.offer.count({ where: { caseId: kase.id } })).toBe(0);
  });

  it("the client's instruction lets it in and is recorded on the offer and in the audit", async () => {
    const kase = await freshCase("ACTIVE");
    const r = await publishOffer(w.f.A.user.id, kase.id, "COLLECT", "sandbox", { clientInstruction: true });
    if (!r.ok) throw new Error(r.code);
    expect((await db.offer.findUniqueOrThrow({ where: { id: r.offerId } })).clientInstructionAt).toBeInstanceOf(Date);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "offer.publishCollect", entityId: r.offerId } });
    expect(audit).toMatchObject({ actorId: w.f.A.user.id, actingForOrgId: w.f.A.org.id, metadata: { clientInstruction: true } });
  });

  it("an instruction does not count when the rule does not allow it; a missing rule blocks", async () => {
    await setD4({ ...D4, allowOnClientInstruction: false });
    const kase = await freshCase("ACTIVE");
    expect(await publishOffer(w.f.A.user.id, kase.id, "COLLECT", "sandbox", { clientInstruction: true })).toEqual({ ok: false, code: "ENTRY_RULE" });
    await db.config.delete({ where: d4Key });
    const reached = await freshCase("LAWSUIT_DRAFTED");
    expect(await publishOffer(w.f.A.user.id, reached.id, "COLLECT", "sandbox")).toEqual({ ok: false, code: "ENTRY_RULE" });
    await db.config.create({ data: { key: "d4", environment: "sandbox", status: "TEST", value: D4 } });
    expect(await publishOffer(w.f.A.user.id, reached.id, "COLLECT", "sandbox")).toMatchObject({ ok: true });
  });

  it("the unapproved agency X0 cannot see the offer or open a channel to propose", async () => {
    await setD4(D4);
    const kase = await freshCase("LAWSUIT_DRAFTED");
    const r = await publishOffer(w.f.A.user.id, kase.id, "COLLECT", "sandbox");
    if (!r.ok) throw new Error(r.code);
    expect(await readOffer(w.f.X0.user.id, w.f.X0.org.id, r.offerId, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await expressInterest(w.f.X0.user.id, w.f.X0.org.id, r.offerId, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await db.channel.count({ where: { offerId: r.offerId } })).toBe(0);
  });

  it("with the rule null: publishing is allowed, the handover is blocked (ENTRY_RULE), no right", async () => {
    await setD4({ ...D4, minManageStage: null });
    const kase = await freshCase("LAWSUIT_DRAFTED");
    const dealId = await agreedWithX(kase.id);
    const r = await runHandover(w.f.A.user.id, w.f.A.org.id, dealId, "sandbox", new FakeBillingProvider());
    expect(r).toMatchObject({ ok: true, status: "BLOCKED", lastError: expect.stringContaining("ENTRY_RULE") });
    expect(await db.caseRight.count({ where: { caseId: kase.id } })).toBe(0);
  });

  it("the rule is checked again at handover: an instruction withdrawn by config blocks it, the stage reached lets it through", async () => {
    // Published under an instruction; then the rule stops accepting instructions before the handover.
    await setD4(D4);
    const kase = await freshCase("ACTIVE");
    const dealId = await agreedWithX(kase.id);
    await setD4({ ...D4, allowOnClientInstruction: false });
    const billing = new FakeBillingProvider();
    expect(await runHandover(w.f.A.user.id, w.f.A.org.id, dealId, "sandbox", billing)).toMatchObject({ status: "BLOCKED", lastError: expect.stringContaining("ENTRY_RULE") });
    expect(await db.caseRight.count({ where: { caseId: kase.id } })).toBe(0);

    await db.case.update({ where: { id: kase.id }, data: { manageStage: "LAWSUIT_DRAFTED" } });
    expect(await runHandover(w.f.A.user.id, w.f.A.org.id, dealId, "sandbox", billing)).toMatchObject({ status: "DONE" });
    expect(await db.caseRight.count({ where: { caseId: kase.id, orgId: w.f.X.org.id } })).toBe(1);
  });

  it("an agency suspended after agreeing cannot take over", async () => {
    await setD4(D4);
    const kase = await freshCase("LAWSUIT_DRAFTED");
    const dealId = await agreedWithX(kase.id);
    await db.agency.update({ where: { organizationId: w.f.X.org.id }, data: { status: "suspended" } });
    try {
      expect(await runHandover(w.f.A.user.id, w.f.A.org.id, dealId, "sandbox", new FakeBillingProvider())).toMatchObject({ status: "BLOCKED", lastError: expect.stringContaining("ENTRY_RULE") });
      expect(await db.caseRight.count({ where: { caseId: kase.id } })).toBe(0);
    } finally {
      await db.agency.update({ where: { organizationId: w.f.X.org.id }, data: { status: "approved" } });
    }
  });

  it("the unapproved agency X0 cannot propose on X's channel or take over X's agreed deal", async () => {
    await setD4(D4);
    const kase = await freshCase("LAWSUIT_DRAFTED");
    const dealId = await agreedWithX(kase.id);
    const ch = await db.channel.findFirstOrThrow({ where: { offer: { caseId: kase.id }, counterpartyOrgId: w.f.X.org.id } });
    expect(await proposeTerms(w.f.X0.user.id, w.f.X0.org.id, ch.id, { commissionPct: "5" }, "sandbox")).toMatchObject({ ok: false });
    expect(await runHandover(w.f.X0.user.id, w.f.X0.org.id, dealId, "sandbox", new FakeBillingProvider())).toMatchObject({ ok: false });
    expect(await db.handover.count({ where: { dealId } })).toBe(0);
    expect(await db.caseRight.count({ where: { caseId: kase.id } })).toBe(0);
    expect(await db.dealVersion.count({ where: { dealId } })).toBe(1);
  });

  it("the handover audit records what let the agency in: the client's instruction, or the stage reached", async () => {
    await setD4(D4);
    const entryOf = async (dealId: string) => {
      const h = await db.handover.findUniqueOrThrow({ where: { dealId } });
      const row = await db.auditLog.findFirstOrThrow({ where: { action: "handover.step", entityId: h.id, metadata: { path: ["step"], equals: "PACKAGE" } } });
      return (row.metadata as { ref: { entry: string } }).ref.entry;
    };
    const early = await freshCase("ACTIVE");
    const byInstruction = await agreedWithX(early.id);
    expect(await runHandover(w.f.A.user.id, w.f.A.org.id, byInstruction, "sandbox", new FakeBillingProvider())).toMatchObject({ status: "DONE" });
    expect(await entryOf(byInstruction)).toBe("CLIENT_INSTRUCTION");

    const reached = await freshCase("LAWSUIT_DRAFTED");
    const byStage = await agreedWithX(reached.id);
    expect(await runHandover(w.f.A.user.id, w.f.A.org.id, byStage, "sandbox", new FakeBillingProvider())).toMatchObject({ status: "DONE" });
    expect(await entryOf(byStage)).toBe("STAGE");
  });
});
