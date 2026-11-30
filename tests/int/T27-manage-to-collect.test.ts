import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { F1 } from "@/prisma/f1";
import { seedPriceList } from "@/prisma/price-list";
import { createFixtures, type Fixtures } from "./fixtures";

vi.mock("@/lib/providers/storage", () => ({ storage: { put: async () => undefined } }));
vi.mock("@/lib/env", () => ({ env: { APP_ENV: "sandbox", APP_URL: "https://debtoria.test" } }));
vi.mock("server-only", () => ({}));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { createClaimCase, addClaimItem, confirmClaimItem, activateCase } = await import("@/lib/services/claims");
const { recordPayment, readBalance } = await import("@/lib/services/debtor-payments");
const { listOffers, readOffer, expressInterest } = await import("@/lib/services/offers");
const { searchAgencyAction } = await import("@/app/[locale]/(panel)/panel/vymahat/actions");
const { default: CaseOverviewPage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/page");
const { default: AgencyFeedPage } = await import("@/app/[locale]/agency/feed/page");

async function signIn(userId: string) {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 60_000), mfaVerifiedAt: new Date() } })).id;
}

let f: Fixtures;
let caseId: string;
let offerId: string;
let sentinels: string[];
const rows = async () => ({ cases: await db.case.count(), items: await db.claimItem.count() });

beforeAll(async () => {
  f = await createFixtures(db);
  await db.config.createMany({
    data: [
      { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } },
      { key: "d4", environment: "sandbox", status: "TEST", value: { minManageStage: "LAWSUIT_DRAFTED", allowOnClientInstruction: true, manualAgencyCheck: true } },
    ],
  });
  await seedPriceList(db);
  // F1: four invoices of 100 000 Kč, confirmed and activated by A, then 50 000 Kč paid.
  const created = await createClaimCase(f.A.user.id, f.A.org.id, { debtor: F1.debtor, debtorKind: F1.debtorKind }, "sandbox");
  if (!created.ok) throw new Error(created.code);
  caseId = created.caseId;
  for (const inv of F1.invoices) {
    const added = await addClaimItem(f.A.user.id, caseId, inv, null, "sandbox");
    if (!added.ok) throw new Error(added.code);
    await confirmClaimItem(f.A.user.id, added.itemId, "sandbox");
  }
  const activated = await activateCase(f.A.user.id, caseId, "sandbox");
  if (!activated.ok) throw new Error(activated.code);
  await recordPayment(f.A.user.id, caseId, { paidOn: "2026-11-20", amount: "50000.00", externalRef: "VS-T27" }, "sandbox");
  // Stand-in for the SPRAVOVAT steps (B08–B15): F1 has reached the lawsuit working draft, the D4 minimum.
  await db.case.update({ where: { id: caseId }, data: { manageStage: "LAWSUIT_DRAFTED" } });
  const kase = await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { reference: true } });
  sentinels = [F1.debtor.name, F1.debtor.vatId, "Smyšlená", "Kotvice", f.A.org.legalName, f.A.user.email, F1.invoices[0].sourceId, kase.reference, caseId];
});

const leaks = (text: string) => sentinels.filter((s) => text.includes(s));

describe("T27 Manage → Collect", () => {
  it("'Hledat agenturu' on the card publishes a COLLECT offer of the same case with the card's balance; no new case or claim item", async () => {
    await signIn(f.A.user.id);
    const card = renderToStaticMarkup(await CaseOverviewPage({ params: Promise.resolve({ locale: "cs", id: caseId }), searchParams: Promise.resolve({}) }));
    expect(card).toContain("Hledat agenturu");

    const before = await rows();
    const fd = new FormData();
    fd.set("locale", "cs");
    fd.set("caseId", caseId);
    const redirected = await searchAgencyAction(fd).catch((e: { digest?: string }) => e.digest ?? "");
    const offer = await db.offer.findFirstOrThrow({ where: { caseId, type: "COLLECT", status: "PUBLISHED" } });
    offerId = offer.id;
    expect(redirected).toContain(`/cs/panel/vymahat/nabidky/${offerId}`);

    const balance = await readBalance(f.A.user.id, caseId);
    if (!balance.ok) throw new Error(balance.code);
    expect(balance.value.total).toBe("350000.00");
    expect(offer.balance?.toFixed(2)).toBe(balance.value.total);
    expect(await rows()).toEqual(before);
  });

  it("approved agencies X and Y see the U0 summary only: no sentinel, no grant, no right", async () => {
    for (const p of [f.X, f.Y]) {
      const list = await listOffers(p.user.id, p.org.id, "COLLECT", "sandbox");
      if (!list.ok) throw new Error(list.code);
      expect(list.offers.map((o) => o.id)).toEqual([offerId]);
      const read = await readOffer(p.user.id, p.org.id, offerId, "sandbox");
      if (!read.ok) throw new Error(read.code);
      expect(Object.keys(read.offer.summary).sort()).toEqual(["ageDays", "amountBand", "claimType", "currency", "disputeState", "district", "evidenceLevel"]);
      expect(read.offer.summary.amountBand).toBe(">250k");
      expect(leaks(JSON.stringify([list, read]))).toEqual([]);

      await signIn(p.user.id);
      const feed = renderToStaticMarkup(await AgencyFeedPage({ params: Promise.resolve({ locale: "cs" }) } as never));
      expect(feed).toContain(`data-offer-id="${offerId}"`);
      expect(leaks(feed)).toEqual([]);
    }
    expect(await db.accessGrant.count()).toBe(0);
    expect(await db.caseRight.count({ where: { orgId: { in: [f.X.org.id, f.Y.org.id] } } })).toBe(0);
  });

  it("the unapproved agency X0 and a creditor firm B cannot see the offer or open a channel on it", async () => {
    for (const p of [f.X0, f.B]) {
      const list = await listOffers(p.user.id, p.org.id, "COLLECT", "sandbox");
      expect(list).toEqual({ ok: true, offers: [] });
      expect(await readOffer(p.user.id, p.org.id, offerId, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
      expect(await expressInterest(p.user.id, p.org.id, offerId, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    }
    expect(await db.channel.count({ where: { offerId } })).toBe(0);
  });

  it("X's 'Mám zájem' opens its channel; nothing anywhere is charged", async () => {
    expect(await expressInterest(f.X.user.id, f.X.org.id, offerId, "sandbox")).toMatchObject({ ok: true });
    expect(await db.feeCharge.count()).toBe(0);
    expect(await db.accessGrant.count()).toBe(0);
  });
});
