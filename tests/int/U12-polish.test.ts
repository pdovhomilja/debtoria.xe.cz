import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dealWorld, type DealWorld } from "./deal-setup";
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
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { runWalkthrough } = await import("@/scripts/acceptance-walkthrough");
const { default: HistoryPage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/historie/page");
const { default: ArchivePage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/archiv/page");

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
