import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dealWorld, type DealWorld } from "./deal-setup";

// U04: SPRAVOVAT, VYMÁHAT and PRODAT are work screens. Each lists the owner's cases with the stage in that
// section and the next step (a link to the card); "Připravujeme" only when the module is off.
// Data = the E05 walkthrough on the A12 world (A also keeps F1 "CZ-A12-F1" with a published SELL offer).
// MinIO is the outside boundary (in-memory bucket); session rows are real, the cookie is mocked.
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
const { default: SectionPage } = await import("@/app/[locale]/(panel)/panel/[section]/page");

let w: DealWorld;
let r: Awaited<ReturnType<typeof runWalkthrough>>;

async function section(userId: string, slug: string, locale = "cs"): Promise<string> {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 600_000), mfaVerifiedAt: new Date() } })).id;
  return renderToStaticMarkup(await SectionPage({ params: Promise.resolve({ locale, section: slug }), searchParams: Promise.resolve({}) } as never));
}

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
// The table row of one case: its text and the link of its next step.
function row(html: string, caseId: string) {
  const m = html.match(new RegExp(`<tr[^>]*data-case-id="${caseId}"[^>]*>([\\s\\S]*?)</tr>`));
  if (!m) return null;
  const next = m[1].match(/<a[^>]*data-next[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>|<a[^>]*href="([^"]+)"[^>]*data-next[^>]*>([\s\S]*?)<\/a>/);
  return { text: text(m[1]), nextHref: next ? (next[1] ?? next[3]) : null, nextText: next ? text(next[2] ?? next[4]) : null };
}
const caseIds = (html: string) => [...html.matchAll(/data-case-id="([^"]+)"/g)].map((m) => m[1]).sort();

beforeAll(async () => {
  w = await dealWorld(db);
  r = await runWalkthrough(db, w.f, () => undefined);
}, 120_000);

describe("U04 section work screens with walkthrough data", () => {
  it("SPRAVOVAT lists A's cases with the manage stage and the next step to the card; the sold clone is gone", async () => {
    const html = await section(w.f.A.user.id, "spravovat");
    expect(caseIds(html)).toEqual([r.agency.caseId, w.caseId].sort());
    const one = row(html, r.agency.caseId)!;
    expect(one.text).toContain("Návrh žaloby");
    expect(one.nextHref).toBe(`/cs/panel/pripady/${r.agency.caseId}`);
    expect(one.nextText).toBe("Návrh žaloby: pokračujte s advokátem");
    const f1 = row(html, w.caseId)!;
    expect(f1.text).toContain("Koncept");
    expect(f1.nextText).toBe("Doplňte a potvrďte položky, pak případ aktivujte");
    expect(text(html)).not.toMatch(/připravujeme/i);
  });

  it("VYMÁHAT shows the clone with agency X as awarded and F1 as not handed to an agency", async () => {
    const html = await section(w.f.A.user.id, "vymahat");
    const one = row(html, r.agency.caseId)!;
    expect(one.text).toContain("Přiděleno");
    expect(one.nextText).toBe("Sledujte postup agentury");
    expect(one.nextHref).toBe(`/cs/panel/pripady/${r.agency.caseId}`);
    const f1 = row(html, w.caseId)!;
    expect(f1.text).toContain("Nepředáno agentuře");
    expect(f1.nextText).toBe("Najděte agenturu");
    expect(text(html)).not.toMatch(/připravujeme/i);
  });

  it("PRODAT shows F1 on offer and the mandated clone without a sale step; for buyer B the bought clone", async () => {
    const html = await section(w.f.A.user.id, "prodat");
    const f1 = row(html, w.caseId)!;
    expect(f1.text).toContain("Nabízeno k prodeji");
    expect(f1.nextText).toBe("Projděte nabídky kupujících");
    const one = row(html, r.agency.caseId)!;
    expect(one.text).toContain("Nenabízeno");
    expect(one.nextHref).toBeNull();
    expect(text(html)).not.toMatch(/připravujeme/i);

    const b = await section(w.f.B.user.id, "prodat");
    const bought = row(b, r.sale.caseId)!;
    expect(bought.text).toContain("Koupeno");
    expect(bought.nextText).toBe("Nabídněte k prodeji");
    expect(bought.nextHref).toBe(`/cs/panel/pripady/${r.sale.caseId}`);
  });

  it("speaks English on the en screens", async () => {
    const html = await section(w.f.A.user.id, "vymahat", "en");
    expect(row(html, w.caseId)!.nextText).toBe("Find an agency");
    expect(row(html, w.caseId)!.nextHref).toBe(`/en/panel/pripady/${w.caseId}`);
  });

  it("shows the empty state only to a firm with no cases at all", async () => {
    const html = await section(w.f.C.user.id, "vymahat");
    expect(caseIds(html)).toEqual([]);
    expect(text(html)).toContain("Zatím nemáte žádné případy k předání agentuře.");
    expect(text(html)).not.toMatch(/připravujeme/i);
    expect(text(await section(w.f.A.user.id, "vymahat"))).not.toContain("Zatím nemáte žádné případy");
  });

  it("a module switched off shows Připravujeme and no cases", async () => {
    await db.config.update({ where: { key_environment: { key: "modules", environment: "sandbox" } }, data: { value: { manage: true, collect: true, sell: false } } });
    try {
      const html = await section(w.f.A.user.id, "prodat");
      expect(text(html)).toContain("Připravujeme");
      expect(caseIds(html)).toEqual([]);
      expect(text(await section(w.f.A.user.id, "vymahat"))).not.toMatch(/připravujeme/i);
    } finally {
      await db.config.update({ where: { key_environment: { key: "modules", environment: "sandbox" } }, data: { value: { manage: true, collect: true, sell: true } } });
    }
  });
});
