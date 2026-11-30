import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { FakeBillingProvider } from "@/lib/providers/fakes/billing";
import { dealWorld, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
const bucket = vi.hoisted(() => new Map<string, { content: Buffer; contentType: string }>());
vi.mock("@/lib/providers/storage", () => ({
  storage: {
    put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }),
    get: async (key: string) => bucket.get(key)!,
  },
}));

const { proposeTerms, approveDeal, confirmDeal } = await import("@/lib/services/deals");
const { runHandover, confirmPurchasePrice, uploadCompletionEvidence, verifyCompletion } = await import("@/lib/services/handover");
const { recordPayment, setAllocationMode, readBalance } = await import("@/lib/services/debtor-payments");
const { publishOffer, expressInterest } = await import("@/lib/services/offers");
const { loadCaseCard } = await import("@/lib/services/case-read");
const { listMessages, sendStructured, exportChannels } = await import("@/lib/services/channels");
const { readArchive } = await import("@/lib/services/cases");

const D2 = { bindingMoment: "SECOND_APPROVAL", feePaidBeforeU3: false, purchasePriceBeforeU3: true, contractSignature: "SANDBOX_QES", completionVerifiedBy: "SUPPORT" };
const pdf = { type: "application/pdf", bytes: Buffer.from("%PDF-1.4 výpis z účtu") };
const billing = new FakeBillingProvider();
const A_NOTE = "A-NOTE-SENTINEL dlužník slíbil platbu";

let w: DealWorld;
let dealId: string;

// F1 of A sold to B (channels of B, C and X on the SELL offer), completed by support. Before the sale A
// wrote a note and messages with C and B.
beforeAll(async () => {
  w = await dealWorld(db);
  const { f, caseId, channel } = w;
  await db.config.create({ data: { key: "d2", environment: "sandbox", status: "TEST", value: D2 } });
  await db.caseRight.create({ data: { caseId, orgId: f.A.org.id, kind: "OWNER" } });
  await db.caseNote.create({ data: { caseId, authorId: f.A.user.id, body: A_NOTE } });
  const msg = (channelId: string, by: "A" | "B" | "C", type: string) =>
    db.message.create({ data: { channelId, authorOrgId: f[by].org.id, authorUserId: f[by].user.id, kind: "STRUCTURED", structuredType: type, moderation: "NOT_NEEDED" } });
  await msg(channel.C, "C", "before-sale-C");
  await msg(channel.B, "A", "before-sale-A");
  await db.caseEvent.create({ data: { caseId, type: "before-sale-event", actorId: f.A.user.id } });

  const p = await proposeTerms(f.A.user.id, f.A.org.id, channel.B, { price: "250000", packageDocVersionIds: [w.doc1] }, "sandbox");
  if (!p.ok) throw new Error(p.code);
  dealId = p.dealId;
  expect(await approveDeal(f.A.user.id, f.A.org.id, p.versionId, "sandbox")).toMatchObject({ ok: true });
  expect(await confirmDeal(f.B.user.id, f.B.org.id, p.versionId, "t31-agree", "sandbox")).toMatchObject({ ok: true, status: "AGREED" });
  await runHandover(f.A.user.id, f.A.org.id, dealId, "sandbox", billing);
  await confirmPurchasePrice(f.B.user.id, f.B.org.id, dealId, "sandbox", billing);
  await confirmPurchasePrice(f.A.user.id, f.A.org.id, dealId, "sandbox", billing);
  const up = await uploadCompletionEvidence(f.B.user.id, f.B.org.id, dealId, pdf, "sandbox");
  if (!up.ok) throw new Error(up.code);
  expect(await verifyCompletion(f.S.user.id, dealId, up.id, "sandbox", billing)).toMatchObject({ ok: true, status: "DONE" });
});

describe("T31 original owner's access after the sale (D05)", () => {
  it("A changing the balance after the completion → 403", async () => {
    const { f, caseId } = w;
    const pay = { paidOn: "2026-11-30", amount: "1000.00", externalRef: "t31-a" };
    expect(await recordPayment(f.A.user.id, caseId, pay, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await setAllocationMode(f.A.user.id, caseId, { mode: "STATUTORY" }, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await db.payment.count({ where: { caseId } })).toBe(0);
  });

  it("A re-selling F1 → 403; A's live reads of the case (card, balance) are refused too", async () => {
    const { f, caseId } = w;
    const offers = await db.offer.count({ where: { caseId } });
    expect(await publishOffer(f.A.user.id, caseId, "SELL", "sandbox", { evidenceLevel: "CLAIMED" })).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await publishOffer(f.A.user.id, caseId, "COLLECT", "sandbox", { clientInstruction: true })).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await db.offer.count({ where: { caseId } })).toBe(offers);
    expect(await loadCaseCard(f.A.user.id, caseId)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await readBalance(f.A.user.id, caseId)).toEqual({ ok: false, code: "FORBIDDEN" });
    // The sold listing is closed in the completion: nobody new can express interest and reach B.
    expect(await db.offer.findUniqueOrThrow({ where: { id: w.offerId }, select: { status: true, closedAt: true } })).toMatchObject({ status: "CLOSED", closedAt: expect.any(Date) });
    expect(await expressInterest(f.Z.user.id, f.Z.org.id, w.offerId, "sandbox")).toMatchObject({ ok: false });
    expect(await db.channel.count({ where: { offerId: w.offerId, counterpartyOrgId: f.Z.org.id } })).toBe(0);
    // An outsider still learns nothing: NOT_FOUND, not FORBIDDEN.
    expect(await loadCaseCard(f.Z.user.id, caseId)).toEqual({ ok: false, code: "NOT_FOUND" });
  });

  it("A's archive holds A's history up to the completion; B's later messages, events and payments are not returned", async () => {
    const { f, caseId, channel } = w;
    const { grantedAt: completedAt } = await db.caseRight.findFirstOrThrow({ where: { caseId, orgId: f.A.org.id, kind: "ARCHIVE_READONLY" } });
    // After the completion B works on the case: a payment, an event, a message in the winning channel.
    const pay = await recordPayment(f.B.user.id, caseId, { paidOn: "2026-11-30", amount: "1000.00", externalRef: "t31-b" }, "sandbox");
    expect(pay).toMatchObject({ ok: true });
    await db.caseEvent.create({ data: { caseId, type: "after-sale-event", actorId: f.B.user.id } });
    await db.message.create({ data: { channelId: channel.B, authorOrgId: f.B.org.id, authorUserId: f.B.user.id, kind: "STRUCTURED", structuredType: "after-sale-B", moderation: "NOT_NEEDED" } });

    const a = await readArchive(f.A.user.id, caseId);
    if (!a.ok) throw new Error(a.code);
    expect(a.value.until).toEqual(completedAt);
    const events = a.value.events.map((e) => e.type);
    expect(events).toContain("before-sale-event");
    expect(events).not.toContain("after-sale-event");
    expect(a.value.events.every((e) => e.createdAt <= completedAt)).toBe(true);
    const messages = a.value.messages.map((m) => m.structuredType);
    expect(messages).toEqual(expect.arrayContaining(["before-sale-C", "before-sale-A"]));
    expect(messages).not.toContain("after-sale-B");
    expect(a.value.payments).toEqual([]);
    expect(a.value.versions.map((v) => v.id)).toEqual(expect.arrayContaining([w.doc1, w.doc2]));
    expect(a.value.versions.every((v) => v.createdAt <= completedAt)).toBe(true);
    // B's completion evidence (B's bank statement) is B's, not part of A's history.
    expect(a.value.versions.map((v) => v.docType)).not.toContain("completion-evidence");

    // The live channel is closed to A: no new messages read, nothing written.
    expect(await listMessages(f.A.user.id, f.A.org.id, channel.B)).toMatchObject({ ok: false });
    expect(await sendStructured(f.A.user.id, f.A.org.id, channel.B, { type: "question", values: {} }, "sandbox")).toMatchObject({ ok: false });
    const exported = await exportChannels(f.A.user.id, f.A.org.id, "sandbox");
    if (!exported.ok) throw new Error(exported.code);
    expect(exported.channels.flatMap((c) => c.messages.map((m) => m.structuredType))).not.toContain("after-sale-B");

    // Nobody else reads A's archive: not B, not an outsider, not A's worker.
    for (const who of [f.B, f.Z, f.A_w]) expect(await readArchive(who.user.id, caseId)).toEqual({ ok: false, code: "NOT_FOUND" });
  });

  it("B's archive shows no A note and no C channel; only the winning channel is B's", async () => {
    const { f, caseId, channel } = w;
    const card = await loadCaseCard(f.B.user.id, caseId);
    if (!card.ok) throw new Error(card.code);
    expect(JSON.stringify(card.value)).not.toContain("A-NOTE-SENTINEL");

    expect(await listMessages(f.B.user.id, f.B.org.id, channel.C)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await listMessages(f.B.user.id, f.B.org.id, channel.X)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await sendStructured(f.B.user.id, f.B.org.id, channel.C, { type: "question", values: {} }, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    const winning = await listMessages(f.B.user.id, f.B.org.id, channel.B);
    if (!winning.ok) throw new Error(winning.code);
    expect(winning.messages.map((m) => m.structuredType)).toEqual(expect.arrayContaining(["before-sale-A", "after-sale-B"]));

    const exported = await exportChannels(f.B.user.id, f.B.org.id, "sandbox");
    if (!exported.ok) throw new Error(exported.code);
    const ids = exported.channels.map((c) => c.id);
    expect(ids).toContain(channel.B);
    expect(ids).not.toContain(channel.C);
    expect(ids).not.toContain(channel.X);
    expect(exported.channels.flatMap((c) => c.messages.map((m) => m.structuredType))).not.toContain("before-sale-C");

    // C keeps its own side of its channel.
    expect(await listMessages(f.C.user.id, f.C.org.id, channel.C)).toMatchObject({ ok: true });
  });

  it("the audit shows A's OWNER right revoked and B's granted, with timestamps", async () => {
    const { f, caseId } = w;
    const rights = await db.caseRight.findMany({ where: { caseId }, select: { id: true, orgId: true, kind: true, grantedAt: true, revokedAt: true } });
    const aOwner = rights.find((r) => r.orgId === f.A.org.id && r.kind === "OWNER")!;
    const bOwner = rights.find((r) => r.orgId === f.B.org.id && r.kind === "OWNER")!;
    const aArchive = rights.find((r) => r.orgId === f.A.org.id && r.kind === "ARCHIVE_READONLY")!;
    const rows = await db.auditLog.findMany({ where: { entityType: "CaseRight", entityId: { in: rights.map((r) => r.id) } }, orderBy: { createdAt: "asc" } });
    const view = rows.map((r) => [r.action, r.entityId, r.metadata]);
    expect(view).toEqual(
      expect.arrayContaining([
        ["caseRight.revoke", aOwner.id, { caseId, orgId: f.A.org.id, kind: "OWNER", sourceDealId: dealId, revokedAt: aOwner.revokedAt!.toISOString() }],
        ["caseRight.grant", bOwner.id, { caseId, orgId: f.B.org.id, kind: "OWNER", sourceDealId: dealId, grantedAt: bOwner.grantedAt.toISOString() }],
        ["caseRight.grant", aArchive.id, { caseId, orgId: f.A.org.id, kind: "ARCHIVE_READONLY", sourceDealId: dealId, grantedAt: aArchive.grantedAt.toISOString() }],
      ]),
    );
    expect(rows).toHaveLength(3);
    // Written by support's verification in the completion's transaction: one moment for the revoke and both grants.
    expect(new Set(rows.map((r) => r.actorId))).toEqual(new Set([f.S.user.id]));
    expect(aOwner.revokedAt).toEqual(bOwner.grantedAt);
    expect(aArchive.grantedAt).toEqual(bOwner.grantedAt);
  });

  it("after a resale the buyer's archive holds only its own channels, not the ones of the owner it bought from", async () => {
    const { f, caseId, channel } = w;
    // B later sells F1 on: the completion revokes B's OWNER right and grants B ARCHIVE_READONLY (as activateRights does).
    const at = new Date();
    await db.caseRight.updateMany({ where: { caseId, orgId: f.B.org.id, kind: "OWNER", revokedAt: null }, data: { revokedAt: at } });
    await db.caseRight.create({ data: { caseId, orgId: f.B.org.id, kind: "ARCHIVE_READONLY", sourceDealId: "resale", grantedAt: at } });
    const b = await readArchive(f.B.user.id, caseId);
    if (!b.ok) throw new Error(b.code);
    expect(new Set(b.value.messages.map((m) => m.channelId))).toEqual(new Set([channel.B]));
    expect(b.value.messages.map((m) => m.structuredType)).not.toContain("before-sale-C");
  });
});
