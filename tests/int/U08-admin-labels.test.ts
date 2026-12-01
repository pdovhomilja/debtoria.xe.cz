import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { dealWorld, type DealWorld } from "./deal-setup";
import { ABBREVIATIONS, expectHuman, text } from "./human-text";

// U08: the admin readiness page and the audit log speak human Czech, checked by U02's raw-key guard.
// Data = the E05 walkthrough on the A12 world, plus a production fee config so the readiness
// page lists every kind of item. MinIO is the outside boundary (in-memory bucket); session rows are real,
// the cookie is mocked.
vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
vi.mock("@/lib/providers/storage", () => {
  const bucket = new Map<string, { content: Buffer; contentType: string }>();
  return { storage: { put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }), get: async (key: string) => bucket.get(key)! } };
});
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { runWalkthrough } = await import("@/scripts/acceptance-walkthrough");
const { default: ReadinessPage } = await import("@/app/[locale]/admin/pripravenost/page");
const { default: AuditPage } = await import("@/app/[locale]/admin/audit/page");

let w: DealWorld;
let adminId: string;

async function render(page: (props: never) => Promise<React.ReactElement>, locale: string, searchParams: Record<string, string> = {}): Promise<string> {
  sessionCookie = (await db.session.create({ data: { userId: adminId, expiresAt: new Date(Date.now() + 600_000), mfaVerifiedAt: new Date() } })).id;
  return renderToStaticMarkup(await page({ params: Promise.resolve({ locale }), searchParams: Promise.resolve(searchParams) } as never));
}

// The payload column is the stored evidence (IDs, hashes, enum values) shown as it is: not a label.
const withoutPayload = (html: string) => html.replace(/<pre[\s\S]*?<\/pre>/g, " ");
// Every page of the audit log, newest first.
async function auditPages(locale: string): Promise<string[]> {
  const pages: string[] = [];
  for (let page = 1; ; page++) {
    const html = await render(AuditPage, locale, { page: String(page) });
    pages.push(html);
    if (!html.includes(`page=${page + 1}`)) break;
  }
  return pages;
}
const MODELS = Object.values(Prisma.ModelName);
const englishEntities = (t: string) => MODELS.filter((m) => new RegExp(`\\b${m}\\b`).test(t));

beforeAll(async () => {
  w = await dealWorld(db);
  await runWalkthrough(db, w.f, () => undefined);
  adminId = (await db.user.create({ data: { email: "admin@u08.test", role: "ADMIN", mfaEnabled: true } })).id;
  await db.config.create({ data: { key: "d1", environment: "production", status: "TEST", value: { feeScheduleVersion: { COLLECT: 1, SELL: 1 } } } });
}, 120_000);

describe("U08 admin readiness page and audit log in human Czech", () => {
  it.each(["cs", "en"])("%s: readiness page has no dictionary key, enum or raw item code", async (locale) => {
    const html = await render(ReadinessPage, locale);
    expectHuman(html, `readiness (${locale})`);
    const items = [...html.matchAll(/<li[^>]*data-item="([^"]+)"[^>]*>([\s\S]*?)<\/li>/g)];
    expect(items.map((m) => m[1].split(":")[0])).toEqual(expect.arrayContaining(["module", "config", "feeSchedule", "plan", "template", "provider"]));
    for (const [, key, li] of items) {
      const code = key.split(":")[1];
      if (ABBREVIATIONS.has(code)) continue; // COLLECT and SELL are the English product names
      expect(text(li), key).not.toMatch(new RegExp(`(?<![\\p{L}\\d])${code}(?![\\p{L}\\d])`, "u"));
    }
    if (locale === "cs") expect(englishEntities(text(html))).toEqual([]);
  });

  it.each(["FORBIDDEN", "REASON_REQUIRED", "CONFIG_MISSING"])("cs: a refused PRODAT switch (%s) reads as a sentence, not a code", async (code) => {
    const html = await render(ReadinessPage, "cs", { refused: code });
    expectHuman(html, `readiness refused ${code}`);
    expect(text(html)).toContain("Odmítnuto:");
  });

  it("cs: readiness names configs, plans, templates and providers in Czech", async () => {
    const t = text(await render(ReadinessPage, "cs"));
    for (const label of ["Poplatek za dohodu a kdo ho platí", "Sazebník poplatků: VYMÁHAT", "Tarif: Start", "Pracovní návrh předžalobní výzvy", "Platby a předplatné", "zkušební"]) expect(t).toContain(label);
  });

  it.each(["cs", "en"])("%s: audit log has no dictionary key, enum or English entity name on any page", async (locale) => {
    const pages = await auditPages(locale);
    expect(pages.length).toBe(2);
    for (const [i, html] of pages.entries()) {
      expectHuman(withoutPayload(html), `audit page ${i + 1} (${locale})`);
      if (locale === "cs") expect(englishEntities(text(withoutPayload(html))), `audit page ${i + 1}`).toEqual([]);
    }
  });

  it("cs: audit rows show the Czech action, entity and the actor with a role label", async () => {
    const t = (await auditPages("cs")).map((h) => text(withoutPayload(h))).join(" ");
    for (const label of ["Dokument vygenerován", "Verze dokumentu", "Případ", "Předžalobní výzva odeslána"]) expect(t).toContain(label);
    expect(t).toMatch(/\S+@\S+ · (Věřitel|Člen agentury|Vlastník|Advokát)/);
  });
});
