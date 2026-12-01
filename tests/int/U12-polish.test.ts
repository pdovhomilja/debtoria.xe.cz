import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dealOnCase, dealWorld, type DealWorld } from "./deal-setup";
import { text } from "./human-text";

// U12: admin menu, audit and history polish; proposal buttons. Data = the E05 walkthrough on the A12
// world (clone 1 handed over to agency X, clone 2 sold to B). MinIO is the outside boundary (in-memory
// bucket); session rows are real, the cookie is mocked.
vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
vi.mock("@/lib/providers/storage", () => {
  const bucket = new Map<string, { content: Buffer; contentType: string }>();
  return { storage: { put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }), get: async (key: string) => bucket.get(key)! } };
});
vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), usePathname: () => "/cs/admin" }));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { runWalkthrough } = await import("@/scripts/acceptance-walkthrough");
const { default: HistoryPage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/historie/page");
const { default: ArchivePage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/archiv/page");
const { default: AuditPage } = await import("@/app/[locale]/admin/audit/page");
const { default: DealPage } = await import("@/app/[locale]/(panel)/panel/dohoda/[id]/page");
const { proposeTerms } = await import("@/lib/services/deals");
const { default: FeedPage } = await import("@/app/[locale]/agency/feed/page");
const { default: AdminLayout } = await import("@/app/[locale]/admin/layout");

let w: DealWorld;
let r: Awaited<ReturnType<typeof runWalkthrough>>;

const html = async (userId: string, page: () => Promise<React.ReactElement>) => {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 600_000), mfaVerifiedAt: new Date() } })).id;
  return renderToStaticMarkup(await page());
};
const table = (page: string) => page.match(/<table[\s\S]*?<\/table>/)?.[0] ?? "";
const rows = (tableHtml: string) => [...tableHtml.matchAll(/<tr[^>]*>\s*<td[^>]*>([\s\S]*?)<\/td>\s*<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => [text(m[1]).trim(), text(m[2]).trim()]);
const params = (id: string) => Promise.resolve({ locale: "cs", id });
const TIME = /\b\d{1,2}:\d{2}\b/;

beforeAll(async () => {
  w = await dealWorld(db);
  r = await runWalkthrough(db, w.f, () => undefined);
}, 120_000);

describe("U12 history and archive name the handover step and show the time", () => {
  it("clone 1: every History row has a time; handover steps read 'Předání: …', never a bare 'Krok předání'", async () => {
    const t = table(await html(w.f.A.user.id, () => HistoryPage({ params: params(r.agency.caseId) } as never)));
    const list = rows(t);
    expect(list.length).toBeGreaterThan(10);
    for (const [label, at] of list) expect(at, label).toMatch(TIME);
    const labels = list.map(([label]) => label);
    expect(labels).not.toContain("Krok předání");
    expect(labels).toEqual(expect.arrayContaining(["Předání: balíček odeslán", "Předání: smlouva podepsána", "Předání: faktura poplatku vystavena"]));
  });

  it("clone 2: the seller's archive rows have a time and the sale's steps by name", async () => {
    const t = table(await html(w.f.A.user.id, () => ArchivePage({ params: params(r.sale.caseId) } as never)));
    const list = rows(t);
    expect(list.length).toBeGreaterThan(5);
    for (const [label, at] of list) expect(at, label).toMatch(TIME);
    const labels = list.map(([label]) => label);
    expect(labels).not.toContain("Krok předání");
    expect(labels).toEqual(expect.arrayContaining(["Předání: balíček odeslán", "Předání: kupní cena potvrzena"]));
  });
});

// cuid() ids: "c" + 24 lower-case letters/digits.
const CUID = /\bc[a-z0-9]{24}\b/g;
// The payload column is the stored evidence (IDs, hashes) shown as it is, behind "Zobrazit data" (U08).
const withoutPayload = (page: string) => page.replace(/<pre[\s\S]*?<\/pre>/g, " ");

describe("U12 audit log: Czech heading, human references", () => {
  it("cs: heading 'Auditní záznam'; no cuid on any page; case rows name the case number, document rows the document", async () => {
    const admin = await db.user.create({ data: { email: "admin@u12.test", role: "ADMIN", mfaEnabled: true } });
    const pages: string[] = [];
    for (let page = 1; ; page++) {
      const p = await html(admin.id, () => AuditPage({ params: Promise.resolve({ locale: "cs" }), searchParams: Promise.resolve({ page: String(page) }) } as never));
      pages.push(p);
      if (!p.includes(`page=${page + 1}`)) break;
    }
    expect(text(pages[0])).toContain("Auditní záznam.");
    expect(text(pages[0])).not.toContain("Audit log");
    const all = pages.map((p) => text(withoutPayload(p))).join(" ");
    expect(all.match(CUID) ?? []).toEqual([]);
    const { reference } = await db.case.findUniqueOrThrow({ where: { id: r.agency.caseId }, select: { reference: true } });
    expect(all).toContain(reference);
    expect(all).toContain(`Pracovní návrh předžalobní výzvy · v1 · ${reference}`);
  });
});

// A COLLECT deal of A with X on a fresh case: X proposed version 1 (dealOnCase).
async function collectDeal(reference: string) {
  const { f } = w;
  const kase = await db.case.create({
    data: { reference, ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "5000.00", currency: "CZK", manageStage: "LAWSUIT_DRAFTED" },
    select: { id: true },
  });
  await db.caseRight.create({ data: { caseId: kase.id, orgId: f.A.org.id, kind: "OWNER" } });
  const versionId = await dealOnCase(db, kase.id, f.A, f.X);
  const v = await db.dealVersion.findUniqueOrThrow({ where: { id: versionId }, select: { deal: { select: { id: true, offerId: true } } } });
  const ch = await db.channel.findUniqueOrThrow({ where: { offerId_counterpartyOrgId: { offerId: v.deal.offerId, counterpartyOrgId: f.X.org.id } }, select: { id: true } });
  return { ...v.deal, channelId: ch.id };
}
const WITHDRAW = "Stáhnout svůj návrh";
const dealPage = (dealId: string) => () => DealPage({ params: Promise.resolve({ locale: "cs", id: dealId }), searchParams: Promise.resolve({}) } as never);

describe("U12 withdraw only for the proposer", () => {
  it("X proposed: the owner A sees reject but no withdraw; after A proposes version 2, A sees withdraw", async () => {
    const { f } = w;
    const d = await collectDeal("CZ-U12-1");
    const before = text(await html(f.A.user.id, dealPage(d.id)));
    expect(before).toContain("Odmítnout dohodu");
    expect(before).not.toContain(WITHDRAW);

    expect(await proposeTerms(f.A.user.id, f.A.org.id, d.channelId, { commissionPct: "25" }, "sandbox")).toMatchObject({ ok: true });
    const after = text(await html(f.A.user.id, dealPage(d.id)));
    expect(after).toContain(WITHDRAW);
  });
});

describe("U12 agency with a pending proposal", () => {
  it("X's feed card for an offer X proposed on reads 'Váš návrh čeká', not a second 'Navrhnout podmínky'; Y still gets 'Navrhnout podmínky'", async () => {
    const { f } = w;
    const d = await collectDeal("CZ-U12-2");
    const card = (page: string) => page.match(new RegExp(`<li[^>]*data-offer-id="${d.offerId}"[\\s\\S]*?</li>`))?.[0] ?? "";
    const feed = () => FeedPage({ params: Promise.resolve({ locale: "cs" }) } as never);
    const mine = text(card(await html(f.X.user.id, feed)));
    expect(mine).toContain("Váš návrh čeká");
    expect(mine).not.toContain("Navrhnout podmínky");
    const other = text(card(await html(f.Y.user.id, feed)));
    expect(other).toContain("Navrhnout podmínky");
    expect(other).not.toContain("Váš návrh čeká");
  });

  it("an expired proposal no longer waits: X's card offers 'Navrhnout podmínky' again (expiry is lazy, the deal row is still open)", async () => {
    const { f } = w;
    const d = await collectDeal("CZ-U12-3");
    await db.deal.update({ where: { id: d.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
    const card = (page: string) => page.match(new RegExp(`<li[^>]*data-offer-id="${d.offerId}"[\\s\\S]*?</li>`))?.[0] ?? "";
    const mine = text(card(await html(f.X.user.id, () => FeedPage({ params: Promise.resolve({ locale: "cs" }) } as never))));
    expect(mine).toContain("Navrhnout podmínky");
    expect(mine).not.toContain("Váš návrh čeká");
  });
});

// No browser runs in the test suites: the 1280 px measurement is in the PR (Playwright, before/after).
// This guards the cause it found: the links sat in a one-line scroll strip that the language switcher
// covered, so 15 of 22 links were cut off at 1280 px. The menu must wrap instead and hide nothing.
describe("U12 admin menu wraps instead of overflowing", () => {
  it("the menu links sit in a wrapping row with no clipping scroll strip, each label on one line", async () => {
    const page = renderToStaticMarkup(await AdminLayout({ children: null, params: Promise.resolve({ locale: "cs" }) } as never));
    const nav = page.match(/<nav[\s\S]*?<\/nav>/)?.[0] ?? "";
    const row = nav.match(/<div class="([^"]*)">\s*<a[^>]*href="\/cs\/admin"/)?.[1] ?? "";
    expect(row.split(" ")).toContain("flex-wrap");
    expect(nav).not.toMatch(/overflow-(x-)?(auto|hidden|scroll)/);
    const links = [...nav.matchAll(/<a [^>]*class="([^"]*)"[^>]*href="\/cs\/admin\/[^"]*"|<a [^>]*href="\/cs\/admin\/[^"]*"[^>]*class="([^"]*)"/g)];
    expect(links.length).toBe(21);
    for (const m of links) expect((m[1] ?? m[2]).split(" ")).toContain("whitespace-nowrap");
    expect(text(nav)).toContain("Auditní záznam");
  });
});
