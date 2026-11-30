import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { createFixtures, type Fixtures } from "./fixtures";

// The pages read the session cookie through next/headers; the session row itself is real.
let sessionCookie: string | undefined;
vi.mock("server-only", () => ({}));
// Publishing reaches notify() (D02 wanted profiles), whose providers need the MinIO settings.
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { publishOffer, listOffers, readOffer, closeOffer, saveWantedProfile, closeWantedProfile, listWantedProfiles } = await import("@/lib/services/offers");
const { default: SellListPage } = await import("@/app/[locale]/(panel)/panel/prodat/nabidky/page");
const { default: SellOfferPage } = await import("@/app/[locale]/(panel)/panel/prodat/nabidky/[id]/page");
const { default: CollectListPage } = await import("@/app/[locale]/(panel)/panel/vymahat/nabidky/page");
const { default: BuyPage } = await import("@/app/[locale]/(panel)/panel/prodat/kupuji/page");
const { default: BuyOfferPage } = await import("@/app/[locale]/(panel)/panel/prodat/kupuji/[offerId]/page");

async function signIn(userId: string | null) {
  sessionCookie = userId ? (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 60_000), mfaVerifiedAt: new Date() } })).id : undefined;
}
const html = async (page: Promise<React.ReactNode>) => renderToStaticMarkup(await page);
type ListPage = (props: { params: Promise<{ locale: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) => Promise<React.ReactNode>;
const listPage = (P: ListPage) => html(P({ params: Promise.resolve({ locale: "cs" }), searchParams: Promise.resolve({}) }));
const offerPage = (id: string) =>
  html(SellOfferPage({ params: Promise.resolve({ locale: "cs", id }), searchParams: Promise.resolve({}) }));

let f: Fixtures;
let sentinels: string[];
let sellOfferId: string;
let collectOfferId: string;

beforeAll(async () => {
  f = await createFixtures(db);
  await db.config.createMany({
    data: [
      { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } },
      { key: "d4", environment: "sandbox", status: "TEST", value: { minManageStage: "LAWSUIT_DRAFTED", allowOnClientInstruction: true, manualAgencyCheck: true } },
    ],
  });
  // F1 (synthetic, spec §3.10): A's claim of 400 000 Kč against D, invoices, an uploaded original.
  await db.debtor.update({
    where: { id: f.D.id },
    data: { vatId: "27082440", address: { street: "Sentinelová 12", city: "Řevnice", district: "Praha-západ" } },
  });
  const kase = await db.case.create({
    data: {
      reference: "CZ-T07-F1",
      ownerOrgId: f.A.org.id,
      debtorId: f.D.id,
      jurisdiction: "CZ",
      language: "CS",
      amount: "400000.00",
      currency: "CZK",
      dueDate: new Date("2026-06-29"),
      description: "Faktury FV-2026-0042 až 0045, ústní objednávka",
      evidence: {
        create: { kind: "invoice", objectKey: "cases/x/opaque", fileName: "faktura-FV-2026-0042-original.pdf", mimeType: "application/pdf", sha256: "a".repeat(64) },
      },
    },
    select: { id: true },
  });
  sentinels = [f.D.name, "27082440", f.A.org.legalName, f.A.user.email, "FV-2026-0042", "faktura-FV-2026-0042-original.pdf", "Sentinelová", "Řevnice", "CZ-T07-F1", kase.id];

  const sell = await publishOffer(f.A.user.id, kase.id, "SELL", "sandbox");
  const collect = await publishOffer(f.A.user.id, kase.id, "COLLECT", "sandbox", { clientInstruction: true });
  if (!sell.ok || !collect.ok) throw new Error("publish failed");
  sellOfferId = sell.offerId;
  collectOfferId = collect.offerId;
});

const leaks = (text: string) => sentinels.filter((s) => text.includes(s));

describe("T07 safe U0 listing", () => {
  it("sends a visitor to the login page and gives the service nothing", async () => {
    await signIn(null);
    await expect(offerPage(sellOfferId)).rejects.toMatchObject({ digest: expect.stringContaining("/login") });
    await expect(listPage(SellListPage)).rejects.toMatchObject({ digest: expect.stringContaining("/login") });
    expect(await readOffer(null, f.B.org.id, sellOfferId, "sandbox")).toEqual({ ok: false, code: "UNAUTHENTICATED" });
  });

  it("shows B and C the whitelisted summary only: band, age, claim type, district, dispute, evidence level", async () => {
    for (const p of [f.B, f.C]) {
      const read = await readOffer(p.user.id, p.org.id, sellOfferId, "sandbox");
      if (!read.ok) throw new Error(read.code);
      expect(read.offer.summary).toEqual({
        amountBand: ">250k",
        currency: "CZK",
        ageDays: expect.any(Number),
        claimType: "BUSINESS",
        district: "Praha-západ",
        disputeState: "NONE",
        evidenceLevel: "DOCUMENTED",
      });
      expect(leaks(JSON.stringify(read))).toEqual([]);
    }
  });

  it("keeps every sentinel out of B's and C's JSON, HTML and listing (search) results; COLLECT is listed to approved agencies only (C01)", async () => {
    for (const p of [f.B, f.C]) {
      const list = await listOffers(p.user.id, p.org.id, "SELL", "sandbox");
      if (!list.ok) throw new Error(list.code);
      expect(list.offers.map((o) => o.id)).toEqual([sellOfferId]);
      expect(leaks(JSON.stringify(list))).toEqual([]);
      expect(await listOffers(p.user.id, p.org.id, "COLLECT", "sandbox")).toEqual({ ok: true, offers: [] });
      await signIn(p.user.id);
      for (const page of [await offerPage(sellOfferId), await listPage(SellListPage)]) {
        expect(page).toContain("Praha-západ"); // the summary is really on the page
        expect(leaks(page)).toEqual([]);
      }
      expect(await listPage(CollectListPage)).not.toContain("Praha-západ");
    }
    const agency = await listOffers(f.X.user.id, f.X.org.id, "COLLECT", "sandbox");
    if (!agency.ok) throw new Error(agency.code);
    expect(agency.offers.map((o) => o.id)).toEqual([collectOfferId]);
    expect(agency.offers[0].summary.district).toBe("Praha-západ");
    expect(leaks(JSON.stringify(agency))).toEqual([]);
  });

  it("hides a closed offer and an unknown id (NOT_FOUND), and lists nothing while the module is off", async () => {
    expect(await readOffer(f.B.user.id, f.B.org.id, "no-such-offer", "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await closeOffer(f.B.user.id, collectOfferId, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await closeOffer(f.A.user.id, collectOfferId, "sandbox")).toEqual({ ok: true });
    expect(await readOffer(f.X.user.id, f.X.org.id, collectOfferId, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await listOffers(f.X.user.id, f.X.org.id, "COLLECT", "sandbox")).toEqual({ ok: true, offers: [] });

    await db.config.update({ where: { key_environment: { key: "modules", environment: "sandbox" } }, data: { value: { manage: true, collect: true, sell: false } } });
    expect(await listOffers(f.B.user.id, f.B.org.id, "SELL", "sandbox")).toEqual({ ok: false, code: "FEATURE_DISABLED" });
    expect(await readOffer(f.B.user.id, f.B.org.id, sellOfferId, "sandbox")).toEqual({ ok: false, code: "FEATURE_DISABLED" });
  });

  it("lets only the owner publish: worker A_w and firm Z are refused, and a repeat publish returns the same offer", async () => {
    const kase = (await db.offer.findUniqueOrThrow({ where: { id: sellOfferId }, select: { caseId: true } })).caseId;
    await db.config.update({ where: { key_environment: { key: "modules", environment: "sandbox" } }, data: { value: { manage: true, collect: true, sell: true } } });
    expect(await publishOffer(f.A_w.user.id, kase, "SELL", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    const z = await publishOffer(f.Z.user.id, kase, "SELL", "sandbox");
    expect(z).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(leaks(JSON.stringify(z))).toEqual([]);
    expect(await publishOffer(f.A.user.id, kase, "SELL", "sandbox")).toEqual({ ok: true, offerId: sellOfferId });
    expect(await db.auditLog.count({ where: { action: "offer.publishSell", entityId: sellOfferId, actingForOrgId: f.A.org.id } })).toBe(1);
  });
});

// D02 Kupuji: the buyer's view filters the same whitelisted listing; "hledám" profiles filter and notify.
describe("T07 Kupuji (buyer view)", () => {
  const buyPage = (q: Record<string, string> = {}) => html(BuyPage({ params: Promise.resolve({ locale: "cs" }), searchParams: Promise.resolve(q) }));
  const buyOfferPage = (offerId: string) => html(BuyOfferPage({ params: Promise.resolve({ locale: "cs", offerId }), searchParams: Promise.resolve({}) }));

  beforeAll(async () => {
    await db.config.update({ where: { key_environment: { key: "modules", environment: "sandbox" } }, data: { value: { manage: true, collect: true, sell: true } } });
  });

  it("filters SELL offers by amount (band), claim type and district", async () => {
    const ids = async (filter: object) => {
      const r = await listOffers(f.B.user.id, f.B.org.id, "SELL", "sandbox", filter);
      if (!r.ok) throw new Error(r.code);
      return r.offers.map((o) => o.id);
    };
    expect(await ids({})).toEqual([sellOfferId]);
    expect(await ids({ minAmount: "300000", claimType: "BUSINESS", district: "praha-západ" })).toEqual([sellOfferId]);
    expect(await ids({ maxAmount: "100000" })).toEqual([]);
    expect(await ids({ claimType: "CONSUMER" })).toEqual([]);
    expect(await ids({ district: "Brno-město" })).toEqual([]);
  });

  it("keeps every sentinel out of B's and C's Kupuji list and offer pages; the filter applies on the page", async () => {
    for (const p of [f.B, f.C]) {
      await signIn(p.user.id);
      for (const page of [await buyPage(), await buyOfferPage(sellOfferId)]) {
        expect(page).toContain("Praha-západ");
        expect(leaks(page)).toEqual([]);
      }
      expect(await buyOfferPage(sellOfferId)).toMatch(/name="price"/);
      expect(await buyPage({ claimType: "CONSUMER" })).not.toContain("Praha-západ");
    }
  });

  it("notifies only the owners of firms whose profile matches a newly published SELL offer, content-free", async () => {
    const saved = await saveWantedProfile(f.B.user.id, f.B.org.id, { minAmount: "100000", claimTypes: ["BUSINESS"] }, "sandbox");
    if (!saved.ok) throw new Error(saved.code);
    expect(await saveWantedProfile(f.C.user.id, f.C.org.id, { maxAmount: "5000" }, "sandbox")).toMatchObject({ ok: true });
    expect(await saveWantedProfile(f.C.user.id, f.C.org.id, { minAmount: "9000", maxAmount: "10" }, "sandbox")).toEqual({ ok: false, code: "INVALID" });
    expect(await saveWantedProfile(f.A_w.user.id, f.A.org.id, {}, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await saveWantedProfile(f.Z.user.id, f.B.org.id, {}, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await listWantedProfiles(f.B.user.id, f.B.org.id)).toMatchObject({ ok: true, profiles: [{ id: saved.id, minAmount: "100000.00", maxAmount: null, claimTypes: ["BUSINESS"] }] });

    const kase = await db.case.create({
      data: { reference: "CZ-T07-F2", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "400000.00", currency: "CZK", dueDate: new Date("2026-06-29") },
      select: { id: true },
    });
    const published = await publishOffer(f.A.user.id, kase.id, "SELL", "sandbox");
    if (!published.ok) throw new Error(published.code);
    const notes = (userId: string) => db.notification.findMany({ where: { userId, template: "wanted.match" }, select: { channel: true, payload: true } });
    const bNotes = await notes(f.B.user.id);
    expect(bNotes.filter((n) => n.channel === "inapp")).toEqual([{ channel: "inapp", payload: { link: `/panel/prodat/kupuji/${published.offerId}` } }]);
    expect(leaks(JSON.stringify(bNotes))).toEqual([]);
    expect(await notes(f.C.user.id)).toEqual([]);
    expect(await notes(f.A.user.id)).toEqual([]);
    // A repeat publish notifies nobody again.
    await publishOffer(f.A.user.id, kase.id, "SELL", "sandbox");
    expect((await notes(f.B.user.id)).length).toBe(bNotes.length);

    // A closed profile no longer notifies.
    expect(await closeWantedProfile(f.Z.user.id, f.B.org.id, saved.id, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await closeWantedProfile(f.B.user.id, f.B.org.id, saved.id, "sandbox")).toEqual({ ok: true });
    expect(await listWantedProfiles(f.B.user.id, f.B.org.id)).toEqual({ ok: true, profiles: [] });
    await closeOffer(f.A.user.id, published.offerId, "sandbox");
    await publishOffer(f.A.user.id, kase.id, "SELL", "sandbox");
    expect((await notes(f.B.user.id)).length).toBe(bNotes.length);
  });
});
