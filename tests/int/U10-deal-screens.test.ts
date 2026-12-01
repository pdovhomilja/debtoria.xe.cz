import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { renderToStaticMarkup } from "react-dom/server";
import { F1 } from "@/prisma/f1";
import { seedDocumentTemplates } from "@/prisma/document-templates";
import { dealOnCase, dealWorld, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
// MinIO is the outside boundary: an in-memory bucket stands in for it (the generated reminder).
const bucket = vi.hoisted(() => new Map<string, { content: Buffer; contentType: string }>());
vi.mock("@/lib/providers/storage", () => ({
  storage: {
    put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }),
    get: async (key: string) => bucket.get(key)!,
  },
}));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { approveDeal } = await import("@/lib/services/deals");
const { createClaimCase, addClaimItem, confirmClaimItem, activateCase } = await import("@/lib/services/claims");
const { generateCaseDocument } = await import("@/lib/services/documents");
const { default: DealPage } = await import("@/app/[locale]/(panel)/panel/dohoda/[id]/page");
const { default: ProposalsPage } = await import("@/app/[locale]/(panel)/panel/vymahat/[offerId]/page");
const { default: ListingPage } = await import("@/app/[locale]/agency/listings/[id]/page");
const { default: DashboardPage } = await import("@/app/[locale]/agency/page");
const { default: FeedPage } = await import("@/app/[locale]/agency/feed/page");

const signIn = async (userId: string) => {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
};
const html = async (userId: string, page: () => Promise<React.ReactElement>) => {
  await signIn(userId);
  return renderToStaticMarkup(await page()).replace(/\s/g, " ");
};
const YOU = "Čeká na vás";
const THEM = "Čeká na druhou stranu";

let w: DealWorld;

// A COLLECT deal of A with X on a fresh case: X proposed version 1, nobody approved yet.
async function collectDeal(reference: string) {
  const { f } = w;
  const kase = await db.case.create({
    data: { reference, ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "5000.00", currency: "CZK", manageStage: "LAWSUIT_DRAFTED" },
    select: { id: true },
  });
  await db.caseRight.create({ data: { caseId: kase.id, orgId: f.A.org.id, kind: "OWNER" } });
  const versionId = await dealOnCase(db, kase.id, f.A, f.X);
  const v = await db.dealVersion.findUniqueOrThrow({ where: { id: versionId }, select: { deal: { select: { id: true, offerId: true } } } });
  return { versionId, dealId: v.deal.id, offerId: v.deal.offerId };
}

const dealPage = (dealId: string) => () => DealPage({ params: Promise.resolve({ locale: "cs", id: dealId }), searchParams: Promise.resolve({}) } as never);
const listingPage = (offerId: string) => () => ListingPage({ params: Promise.resolve({ locale: "cs", id: offerId }), searchParams: Promise.resolve({}) } as never);
const proposalsPage = (offerId: string) => () => ProposalsPage({ params: Promise.resolve({ locale: "cs", offerId }), searchParams: Promise.resolve({}) } as never);

beforeAll(async () => {
  w = await dealWorld(db);
});

describe("U10 deal badge says who must act", () => {
  it("A approved first: A reads 'Čeká na druhou stranu', X reads 'Čeká na vás'", async () => {
    const { f } = w;
    const d = await collectDeal("CZ-U10-1");
    expect(await approveDeal(f.A.user.id, f.A.org.id, d.versionId, "sandbox")).toMatchObject({ ok: true, status: "AWAITING_COUNTERPARTY" });

    const owner = await html(f.A.user.id, dealPage(d.dealId));
    expect(owner).toContain(THEM);
    expect(owner).not.toContain(YOU);
    const list = await html(f.A.user.id, proposalsPage(d.offerId));
    expect(list).toContain(THEM);
    expect(list).not.toContain(YOU);
    const agency = await html(f.X.user.id, listingPage(d.offerId));
    expect(agency).toContain(YOU);
    expect(agency).not.toContain(THEM);
  });

  it("X approved first: A reads 'Čeká na vás' on the deal and the proposal list, X reads 'Čeká na druhou stranu'", async () => {
    const { f } = w;
    const d = await collectDeal("CZ-U10-2");
    expect(await approveDeal(f.X.user.id, f.X.org.id, d.versionId, "sandbox")).toMatchObject({ ok: true, status: "AWAITING_COUNTERPARTY" });

    const owner = await html(f.A.user.id, dealPage(d.dealId));
    expect(owner).toContain(YOU);
    expect(owner).not.toContain(THEM);
    const list = await html(f.A.user.id, proposalsPage(d.offerId));
    expect(list).toContain(YOU);
    expect(list).not.toContain(THEM);
    const agency = await html(f.X.user.id, listingPage(d.offerId));
    expect(agency).toContain(THEM);
    expect(agency).not.toContain(YOU);
  });

  it("the deal page shows the version number only, no terms hash", async () => {
    const { f } = w;
    const d = await collectDeal("CZ-U10-3");
    const page = await html(f.A.user.id, dealPage(d.dealId));
    expect(page.match(/data-field="version"[\s\S]*?<dd>([^<]*)<\/dd>/)?.[1]).toBe("1");
    const { termsHash } = await db.dealVersion.findUniqueOrThrow({ where: { id: d.versionId }, select: { termsHash: true } });
    expect(page).not.toContain(termsHash.slice(0, 12));
  });
});

describe("U10 agency dashboard and feed", () => {
  it("the 'Otevřené nabídky' tile counts the offers the feed lists", async () => {
    const { f } = w;
    const feed = await html(f.Y.user.id, () => FeedPage({ params: Promise.resolve({ locale: "cs" }) } as never));
    const listed = feed.match(/data-offer-id="/g)?.length ?? 0;
    expect(listed).toBeGreaterThan(0); // the COLLECT offers published above
    const dashboard = await html(f.Y.user.id, () => DashboardPage({ params: Promise.resolve({ locale: "cs" }) } as never));
    expect(dashboard.match(/data-stat="openBids"[^>]*>(\d+)</)?.[1]).toBe(String(listed));
  });

  it("a pending agency's dashboard renders, with 0 open offers (feed is approval-only)", async () => {
    const { f } = w;
    const dashboard = await html(f.X0.user.id, () => DashboardPage({ params: Promise.resolve({ locale: "cs" }) } as never));
    expect(dashboard.match(/data-stat="openBids"[^>]*>(\d+)</)?.[1]).toBe("0");
  });

  it("the feed has no empty legacy 'Dostupná nabídková řízení (0)' block", async () => {
    const { f } = w;
    const feed = await html(f.Y.user.id, () => FeedPage({ params: Promise.resolve({ locale: "cs" }) } as never));
    expect(feed).not.toContain("Ve vašich jurisdikcích");
    expect(feed).not.toContain("(0)");
    expect(feed.split("Dostupná nabídková řízení").length - 1).toBe(1); // the page title only
  });
});

describe("U10 reminder footer", () => {
  it("shows a Czech date and no ISO timestamp, template id or document id", async () => {
    const { f } = w;
    await seedDocumentTemplates(db);
    await db.subscription.create({
      data: { orgId: f.A.org.id, planCode: "SCALE", period: "MONTH", status: "TRIALING", trialEndsAt: new Date(Date.now() + 864e5), currentPeriodEnd: new Date(Date.now() + 864e5) },
    });
    const created = await createClaimCase(f.A.user.id, f.A.org.id, { debtor: F1.debtor, debtorKind: "BUSINESS" }, "sandbox");
    if (!created.ok) throw new Error(created.code);
    for (const inv of F1.invoices) {
      const added = await addClaimItem(f.A.user.id, created.caseId, { ...inv, sourceId: `${inv.sourceId}-U10` }, null, "sandbox");
      if (!added.ok) throw new Error(added.code);
      await confirmClaimItem(f.A.user.id, added.itemId, "sandbox");
    }
    const activated = await activateCase(f.A.user.id, created.caseId, "sandbox");
    if (!activated.ok) throw new Error(activated.code);

    const r = await generateCaseDocument(f.A.user.id, created.caseId, "REMINDER", "sandbox", "2026-11-30");
    if (!r.ok) throw new Error(r.code);
    const v = await db.documentVersion.findUniqueOrThrow({ where: { id: r.id } });
    const out = bucket.get(v.objectKey)!.content.toString("utf8");
    const footer = out.match(/<footer class="doc-footer">[\s\S]*?<\/footer>/)![0];

    expect(out).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/); // no ISO timestamp
    expect(out).not.toMatch(/\bc[a-z0-9]{24}\b/); // no cuid: neither the document nor the template id
    expect(out).not.toContain(r.id);
    expect(out).not.toContain(v.templateId!);
    expect(footer).toMatch(/Vygenerováno: <span class="generated-at">\d{1,2}\.\s\d{1,2}\.\s\d{4}/); // "1. 12. 2026 …"
    expect(footer).toContain("verze 1, zkušební vzor");
  });
});
