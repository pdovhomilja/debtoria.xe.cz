import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
// The panel layout's language switcher reads the URL; outside Next's router there is none.
vi.mock("next/navigation", async (original) => ({ ...(await original<typeof import("next/navigation")>()), usePathname: () => "/cs/panel/neexistuje" }));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { proposeTerms, approveDeal, confirmDeal } = await import("@/lib/services/deals");
const { runHandover, confirmPurchasePrice, uploadCompletionEvidence, verifyCompletion } = await import("@/lib/services/handover");
const { default: OverviewPage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/page");
const { default: PaymentsPage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/platby/page");
const { default: ArchivePage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/archiv/page");
const { default: PanelLayout } = await import("@/app/[locale]/(panel)/panel/layout");
const { default: UnknownPage } = await import("@/app/[locale]/(panel)/panel/[...rest]/page");
const { default: PanelNotFound } = await import("@/app/[locale]/(panel)/panel/not-found");

const D2 = { bindingMoment: "SECOND_APPROVAL", feePaidBeforeU3: false, purchasePriceBeforeU3: true, contractSignature: "SANDBOX_QES", completionVerifiedBy: "SUPPORT" };
const billing = new FakeBillingProvider();

let w: DealWorld;

const signIn = async (userId: string) => {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
};
const params = (id: string) => Promise.resolve({ locale: "cs", id });
const noSearch = Promise.resolve({});

// F1 of A sold to B and completed by support (as in T31): A now holds only ARCHIVE_READONLY.
beforeAll(async () => {
  w = await dealWorld(db);
  const { f, caseId, channel } = w;
  await db.config.create({ data: { key: "d2", environment: "sandbox", status: "TEST", value: D2 } });
  await db.caseRight.create({ data: { caseId, orgId: f.A.org.id, kind: "OWNER" } });
  await db.caseEvent.create({ data: { caseId, type: "note", actorId: f.A.user.id } });
  const p = await proposeTerms(f.A.user.id, f.A.org.id, channel.B, { price: "250000", packageDocVersionIds: [w.doc1] }, "sandbox");
  if (!p.ok) throw new Error(p.code);
  expect(await approveDeal(f.A.user.id, f.A.org.id, p.versionId, "sandbox")).toMatchObject({ ok: true });
  expect(await confirmDeal(f.B.user.id, f.B.org.id, p.versionId, "u07-agree", "sandbox")).toMatchObject({ ok: true, status: "AGREED" });
  await runHandover(f.A.user.id, f.A.org.id, p.dealId, "sandbox", billing);
  await confirmPurchasePrice(f.B.user.id, f.B.org.id, p.dealId, "sandbox", billing);
  await confirmPurchasePrice(f.A.user.id, f.A.org.id, p.dealId, "sandbox", billing);
  const up = await uploadCompletionEvidence(f.B.user.id, f.B.org.id, p.dealId, { type: "application/pdf", bytes: Buffer.from("%PDF-1.4 výpis") }, "sandbox");
  if (!up.ok) throw new Error(up.code);
  expect(await verifyCompletion(f.S.user.id, p.dealId, up.id, "sandbox", billing)).toMatchObject({ ok: true, status: "DONE" });
});

describe("U07 seller archive and panel 404", () => {
  it("the seller opening the sold case card (any tab) is sent to the read-only archive, not a 404", async () => {
    const { f, caseId } = w;
    await signIn(f.A.user.id);
    const archive = `/cs/panel/pripady/${caseId}/archiv`;
    await expect(OverviewPage({ params: params(caseId), searchParams: noSearch } as never)).rejects.toMatchObject({ digest: expect.stringContaining(archive) });
    await expect(PaymentsPage({ params: params(caseId), searchParams: noSearch } as never)).rejects.toMatchObject({ digest: expect.stringContaining(archive) });
  });

  it("the archive shows the sale record and the seller's history, with no actions", async () => {
    const { f, caseId } = w;
    await signIn(f.A.user.id);
    const html = renderToStaticMarkup(await ArchivePage({ params: params(caseId) } as never)).replace(/\s/g, " ");
    expect(html).toContain("archiv jen pro čtení");
    expect(html).toMatch(/data-field="salePrice"[^>]*>250 000,00 Kč</);
    expect(html).toMatch(/data-field="buyer"[^>]*>Firma B/);
    expect(html).toContain('data-field="completedAt"');
    expect(html).toContain("Poznámka");
    expect(html).not.toMatch(/<form|<button|<input|<select|<textarea/);
  });

  it("the buyer, an outsider and the seller's worker get a 404 on the archive", async () => {
    const { f, caseId } = w;
    for (const who of [f.B, f.Z, f.A_w]) {
      await signIn(who.user.id);
      await expect(ArchivePage({ params: params(caseId) } as never)).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
    }
    // The outsider still gets a plain 404 on the card, not a redirect that would reveal the case.
    await signIn(f.Z.user.id);
    await expect(OverviewPage({ params: params(caseId), searchParams: noSearch } as never)).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
  });

  it("an unknown panel URL is a 404 that renders the Czech not-found page inside the panel", async () => {
    const { f } = w;
    expect(() => UnknownPage()).toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    await signIn(f.A.user.id);
    const html = renderToStaticMarkup(await PanelLayout({ params: Promise.resolve({ locale: "cs" }), children: createElement(PanelNotFound) } as never));
    expect(html).toContain("Stránka nenalezena");
    expect(html).toContain('href="/cs/panel"');
    expect(html).not.toContain("This page could not be found");
  });
});
