import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dealWorld, setD1, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));

const { proposeTerms, approveDeal, readConfirmation } = await import("@/lib/services/deals");

let w: DealWorld;
let dealId: string;
let proposal: { price: string; packageDocVersionIds: string[]; documentVersionIds: string[] };

beforeAll(async () => {
  w = await dealWorld(db);
  proposal = { price: "250000", packageDocVersionIds: [w.doc1], documentVersionIds: [] };
  const p = await proposeTerms(w.f.A.user.id, w.f.A.org.id, w.channel.B, proposal, "sandbox");
  if (!p.ok) throw new Error(p.code);
  dealId = p.dealId;
});

const current = async () => {
  const d = await db.deal.findUniqueOrThrow({ where: { id: dealId }, select: { status: true, currentVersionId: true } });
  const v = await db.dealVersion.findUniqueOrThrow({ where: { id: d.currentVersionId! }, select: { id: true, n: true } });
  return { status: d.status, ...v };
};
const repropose = async () => {
  const r = await proposeTerms(w.f.A.user.id, w.f.A.org.id, w.channel.B, proposal, "sandbox");
  if (!r.ok) throw new Error(r.code);
};

// Each change, made after A approved the current version: the change itself, and what B's screen shows next.
const CHANGES: [string, () => Promise<void>, (s: Awaited<ReturnType<typeof readConfirmation>>) => void | Promise<void>][] = [
  ["price", async () => ((proposal.price = "260000"), repropose()), (s) => expect(s).toMatchObject({ screen: { price: { amount: "260000.00" } } })],
  [
    "balance",
    // A debtor payment lowers the remaining balance (the claim total stays 400 000).
    async () => void (await db.payment.create({ data: { caseId: w.caseId, amount: "50000.00", currency: "CZK", method: "bank", status: "RECEIVED" } })),
    (s) => expect(s).toMatchObject({ screen: { case: { balance: "350000.00" } } }),
  ],
  [
    "package scope",
    async () => ((proposal.packageDocVersionIds = [w.doc1, w.doc2]), repropose()),
    (s) => expect(s.ok && s.screen.package.map((d) => d.id).sort()).toEqual([w.doc1, w.doc2].sort()),
  ],
  [
    "fee schedule",
    () => setD1(db, 2),
    (s) =>
      expect(s.ok && s.screen.payers).toEqual([
        { side: "OWNER", mine: false, amount: "600.00", currency: "CZK" },
        { side: "COUNTERPARTY", mine: true, amount: "400.00", currency: "CZK" },
      ]),
  ],
  ["attachment", async () => ((proposal.documentVersionIds = [w.doc2]), repropose()), (s) => expect(s).toMatchObject({ screen: { documents: [{ id: w.doc2 }] } })],
  [
    "counterparty",
    async () => void (await db.organization.update({ where: { id: w.f.A.org.id }, data: { legalName: "Firma A nová s.r.o." } })),
    // Not the final-approval screen, so B sees only the pseudonym; the new version holds the new name.
    async (s) => {
      expect(s.ok && s.screen.counterparty).toEqual({ pseudonym: expect.stringMatching(/^ID-/) });
      const v = await db.dealVersion.findUniqueOrThrow({ where: { id: s.ok ? s.screen.version.id : "" } });
      expect(v.terms).toMatchObject({ parties: { owner: { legalName: "Firma A nová s.r.o." } } });
    },
  ],
];

describe("T15 change after approval → new version", () => {
  it.each(CHANGES)("after A's approval, a change of %s makes version n+1, voids the approval, and B's approve of the old version → STALE_VERSION", async (name, change, shows) => {
    const { f } = w;
    const before = await current();
    expect(await approveDeal(f.A.user.id, f.A.org.id, before.id, "sandbox")).toEqual({ ok: true, status: "AWAITING_COUNTERPARTY" });

    await change();

    if (name === "fee schedule") {
      // B's click is the final confirmation: A16 refuses it with FEE_SCHEDULE_CHANGED and writes nothing;
      // A's next write (here A's approval of the old version) makes the new version.
      expect(await approveDeal(f.B.user.id, f.B.org.id, before.id, "sandbox")).toEqual({ ok: false, code: "FEE_SCHEDULE_CHANGED" });
      expect((await current()).id).toBe(before.id);
      expect(await approveDeal(f.A.user.id, f.A.org.id, before.id, "sandbox")).toEqual({ ok: false, code: "STALE_VERSION" });
    } else expect(await approveDeal(f.B.user.id, f.B.org.id, before.id, "sandbox")).toEqual({ ok: false, code: "STALE_VERSION" });
    const after = await current();
    expect(after).toMatchObject({ n: before.n + 1, status: "NEGOTIATING" });
    // A's approval of the old version is kept (append-only) but no longer counts.
    expect(await db.approval.count({ where: { dealVersionId: before.id, side: "OWNER" } })).toBe(1);
    expect(await db.approval.count({ where: { dealVersionId: after.id } })).toBe(0);
    const screen = await readConfirmation(f.B.user.id, f.B.org.id, dealId, "sandbox");
    expect(screen).toMatchObject({ ok: true, screen: { version: { id: after.id }, approved: { mine: false, theirs: false }, completesDeal: false } });
    await shows(screen);
    // A's old approval cannot be replayed onto the new version either.
    expect(await approveDeal(f.A.user.id, f.A.org.id, before.id, "sandbox")).toEqual({ ok: false, code: "STALE_VERSION" });
    expect(await db.feeCharge.count()).toBe(0);
  });

  it("only reads on a page view: a changed case shows as changed, but a reader writes no version", async () => {
    const before = await current();
    const versions = await db.dealVersion.count();
    const audits = await db.auditLog.count();
    await db.payment.create({ data: { caseId: w.caseId, amount: "1000.00", currency: "CZK", method: "bank", status: "RECEIVED" } });
    for (const [u, o] of [[w.f.A.user.id, w.f.A.org.id], [w.f.B.user.id, w.f.B.org.id]] as const) {
      const r = await readConfirmation(u, o, dealId, "sandbox");
      expect(r).toMatchObject({ ok: true, screen: { stale: true, version: { id: before.id }, case: { balance: "349000.00" }, completesDeal: false } });
    }
    expect(await db.dealVersion.count()).toBe(versions);
    expect(await db.auditLog.count()).toBe(audits);
    // An owner's re-proposal of the same negotiated terms writes the new version.
    await repropose();
    const after = await current();
    expect(after.n).toBe(before.n + 1);
    expect(await readConfirmation(w.f.B.user.id, w.f.B.org.id, dealId, "sandbox")).toMatchObject({ ok: true, screen: { stale: false, version: { id: after.id } } });
  });

  it("keeps the version when the same terms are proposed again or read again", async () => {
    const before = await current();
    await repropose();
    await readConfirmation(w.f.B.user.id, w.f.B.org.id, dealId, "sandbox");
    expect(await current()).toEqual(before);
    expect(await db.dealVersion.count({ where: { dealId } })).toBe(before.n);
  });

  it("audits each new version with its hash and the version it replaced", async () => {
    const versions = await db.auditLog.findMany({ where: { action: "deal.version", entityId: dealId }, orderBy: { createdAt: "asc" } });
    expect(versions).toHaveLength(CHANGES.length + 2);
    expect(versions.at(-1)!.metadata).toMatchObject({ n: CHANGES.length + 2, termsHash: expect.stringMatching(/^[0-9a-f]{64}$/), previousVersionId: expect.any(String) });
  });

  it("refuses UPDATE and DELETE on DealVersion and Approval in the database", async () => {
    await expect(db.$executeRaw`UPDATE "DealVersion" SET "termsHash" = 'x'`).rejects.toThrow(/append-only/);
    await expect(db.$executeRaw`DELETE FROM "DealVersion"`).rejects.toThrow(/append-only/);
    await expect(db.$executeRaw`UPDATE "Approval" SET "side" = 'COUNTERPARTY'`).rejects.toThrow(/append-only/);
    await expect(db.$executeRaw`DELETE FROM "Approval"`).rejects.toThrow(/append-only/);
  });
});
