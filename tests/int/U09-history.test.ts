import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { F1 } from "@/prisma/f1";
import { dealWorld, type DealWorld } from "./deal-setup";
import { expectHuman, text } from "./human-text";

// U09: the History tab (and the seller's archive) lists the case's audit events in order, with Czech
// labels: the whole journey, not only "Dokument podepsán". Data = the E05 BMW walkthrough: clone 1 goes
// SPRAVOVAT → attorney → VYMÁHAT (handover to agency X), clone 2 is sold to B.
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
const { default: HistoryPage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/historie/page");
const { default: ArchivePage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/archiv/page");

let w: DealWorld;
let r: Awaited<ReturnType<typeof runWalkthrough>>;

const signIn = async (userId: string) => {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 600_000), mfaVerifiedAt: new Date() } })).id;
};
const params = (id: string) => Promise.resolve({ locale: "cs", id });
// The history table only: the card header names the debtor by design, the labels must not.
const table = (html: string, after = "") => {
  const from = after ? html.indexOf(after) : 0;
  const m = html.slice(from).match(/<table[\s\S]*?<\/table>/);
  return m ? m[0] : "";
};
const firstCell = (tableHtml: string) => [...tableHtml.matchAll(/<tr[^>]*>\s*<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => text(m[1]).trim());

const PII = [F1.debtor.name, F1.debtor.vatId, F1.debtor.address.street, F1.debtor.address.city, F1.debtor.address.zip, "fakturace@modra-kotva.example"];

function expectInOrder(labels: string[], expected: string[]) {
  let at = -1;
  for (const label of expected) {
    const i = labels.indexOf(label, at + 1);
    expect(i, `"${label}" after position ${at} in ${JSON.stringify(labels)}`).toBeGreaterThan(at);
    at = i;
  }
}

beforeAll(async () => {
  w = await dealWorld(db);
  r = await runWalkthrough(db, w.f, () => undefined);
}, 120_000);

describe("U09 case history shows the whole journey", () => {
  it("clone 1: the owner's History tab lists ≥ 10 events in order, SPRAVOVAT through the VYMÁHAT handover, labelled in Czech", async () => {
    await signIn(w.f.A.user.id);
    const html = renderToStaticMarkup(await HistoryPage({ params: params(r.agency.caseId) } as never));
    const t = table(html);
    const labels = firstCell(t);
    expect(labels.length).toBeGreaterThanOrEqual(10);
    expectInOrder(labels, [
      "Případ založen",
      "Položka pohledávky potvrzena",
      "Případ aktivován",
      "Dokument vygenerován",
      "Upomínka odeslána",
      "Zakázka advokátovi objednána",
      "Advokát přijal zakázku",
      "Advokát vydal dokument",
      "Předžalobní výzva odeslána",
      "Nabídka k vymáhání zveřejněna",
      "Zájem o nabídku",
      "Verze dohody schválena",
      "Dohoda uzavřena",
      "Předání zahájeno",
      "Dokument podepsán",
      "Předání dokončeno",
    ]);
    // Only this case: clone 2's sale and other cases' events stay out.
    expect(labels).not.toContain("Nabídka k prodeji zveřejněna");
    expect(labels).not.toContain("Kupní cena potvrzena");
    expectHuman(t, "history of clone 1");
    for (const p of PII) expect(t).not.toContain(p);
  });

  it("clone 2: the seller's archive history ends with the sale and leaves out what the buyer did afterwards", async () => {
    await signIn(w.f.A.user.id);
    const html = renderToStaticMarkup(await ArchivePage({ params: params(r.sale.caseId) } as never));
    const t = table(html);
    const labels = firstCell(t);
    expectInOrder(labels, [
      "Případ založen",
      "Upomínka odeslána",
      "Advokát vydal dokument",
      "Nabídka k prodeji zveřejněna",
      "Dohoda uzavřena",
      "Předání zahájeno",
      "Kupní cena potvrzena",
      "Dokončení ověřeno podporou",
      "Oprávnění k případu odebráno",
      "Předání dokončeno",
    ]);
    expect(labels).not.toContain("Platba dlužníka zapsána");
    expectHuman(t, "archive history of clone 2");
    for (const p of PII) expect(t).not.toContain(p);
  });

  it("clone 2: the buyer's History tab starts at the handover of its purchase and shows its payment", async () => {
    await signIn(w.f.B.user.id);
    const html = renderToStaticMarkup(await HistoryPage({ params: params(r.sale.caseId) } as never));
    const labels = firstCell(table(html));
    expect(labels[0]).toBe("Předání zahájeno");
    expectInOrder(labels, ["Předání zahájeno", "Kupní cena potvrzena", "Předání dokončeno", "Platba dlužníka zapsána"]);
    expect(labels).not.toContain("Případ založen");
    expect(labels).not.toContain("Upomínka odeslána");
  });
});
