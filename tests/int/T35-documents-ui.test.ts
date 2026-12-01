import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { F1, syntheticInvoicePdf } from "@/prisma/f1";
import { seedPriceList } from "@/prisma/price-list";
import { seedDocumentTemplates } from "@/prisma/document-templates";
import { createFixtures, type Fixtures } from "./fixtures";

// U01: the case card's buttons generate the working documents, no scripts. MinIO is the outside
// boundary (in-memory bucket); the session row is real, the cookie comes through a next/headers mock.
const bucket = vi.hoisted(() => new Map<string, { content: Buffer; contentType: string }>());
vi.mock("@/lib/providers/storage", () => ({
  storage: {
    put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }),
    get: async (key: string) => bucket.get(key)!,
  },
}));
vi.mock("@/lib/env", () => ({ env: { APP_ENV: "sandbox", APP_URL: "https://debtoria.test" } }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { createClaimCase, addClaimItem, confirmClaimItem, activateCase } = await import("@/lib/services/claims");
const { orderLegalReview, respondToOrder, issueDocument } = await import("@/lib/services/legal-orders");
const { default: DocumentsPage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/dokumenty/page");
const { default: OverviewPage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/page");
const { generateDocumentAction, sendReminderAction, sendPresuitAction } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/dokumenty/actions");

let f: Fixtures;
type Person = Fixtures["A"];

async function signIn(userId: string) {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 600_000), mfaVerifiedAt: new Date() } })).id;
}

// F1 confirmed and activated by the person's firm, statutory interest, debtor e-mail on record: ACTIVE.
async function activeCase(p: Person): Promise<string> {
  const created = await createClaimCase(p.user.id, p.org.id, { debtor: { ...F1.debtor, email: "dluznik@u01.test" }, debtorKind: "BUSINESS" }, "sandbox");
  if (!created.ok) throw new Error(created.code);
  for (const inv of F1.invoices) {
    const added = await addClaimItem(p.user.id, created.caseId, { ...inv, sourceId: `${inv.sourceId}-${created.caseId}` }, null, "sandbox");
    if (!added.ok) throw new Error(added.code);
    await confirmClaimItem(p.user.id, added.itemId, "sandbox");
  }
  const activated = await activateCase(p.user.id, created.caseId, "sandbox");
  if (!activated.ok) throw new Error(activated.code);
  await db.case.update({ where: { id: created.caseId }, data: { interestMode: "STATUTORY" } });
  return created.caseId;
}

const nbsp = (s: string) => s.replace(/\s/g, " ");
async function documentsTab(caseId: string, searchParams: Record<string, string> = {}): Promise<string> {
  return nbsp(renderToStaticMarkup(await DocumentsPage({ params: Promise.resolve({ locale: "cs", id: caseId }), searchParams: Promise.resolve(searchParams) } as never)));
}
// The generate button for a document type, and the reason printed under it when it is disabled.
const button = (html: string, type: string) => new RegExp(`<button[^>]*data-generate="${type}"[^>]*>`).exec(html)?.[0];
const DISABLED = /\sdisabled=""/;
const reason = (html: string, type: string) => new RegExp(`data-blocked="${type}"[^>]*>([^<]+)<`).exec(html)?.[1];
const stage = async (caseId: string) => (await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { manageStage: true } })).manageStage;

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}
// Runs a server action and returns the URL it redirected to.
async function submit(action: (fd: FormData) => Promise<void>, fields: Record<string, string>): Promise<string> {
  const err = await action(form({ locale: "cs", ...fields })).then(
    () => null,
    (e: { digest?: string }) => e,
  );
  return (err?.digest ?? "").split(";")[2] ?? "";
}

const H1 = { validFrom: new Date("2026-01-01"), ratePct: "3.50", sourceUrl: "https://example.test/TEST-repo-H1-2026" };
const H2 = { validFrom: new Date("2026-07-01"), ratePct: "4.00", sourceUrl: "https://example.test/TEST-repo-H2-2026" };

beforeAll(async () => {
  f = await createFixtures(db);
  await db.config.create({ data: { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } } });
  await seedPriceList(db);
  await seedDocumentTemplates(db);
  await db.repoRate.createMany({ data: [H1, H2].map((r) => ({ ...r, enteredById: f.S.user.id })) });
  await db.subscription.create({
    data: { orgId: f.A.org.id, planCode: "SCALE", period: "MONTH", status: "TRIALING", trialEndsAt: new Date(Date.now() + 864e5), currentPeriodEnd: new Date(Date.now() + 864e5) },
  });
});

describe("T35 working documents from the case card (U01)", () => {
  it("ACTIVE: the reminder button is enabled; the two drafts are disabled with the step they wait for", async () => {
    const caseId = await activeCase(f.A);
    await signIn(f.A.user.id);
    const html = await documentsTab(caseId);
    expect(button(html, "REMINDER")).toBeDefined();
    expect(button(html, "REMINDER")).not.toMatch(DISABLED);
    expect(button(html, "PRESUIT_DRAFT")).toMatch(DISABLED);
    expect(reason(html, "PRESUIT_DRAFT")).toBe("Návrh předžalobní výzvy navazuje na odeslanou upomínku.");
    expect(button(html, "LAWSUIT_DRAFT")).toMatch(DISABLED);
    expect(reason(html, "LAWSUIT_DRAFT")).toBe("Návrh žaloby navazuje na předžalobní výzvu vydanou advokátem a odeslanou dlužníkovi.");
  });

  it("the owner clicks through: reminder → send → pre-suit draft → attorney issues → send → lawsuit draft, stage by stage", async () => {
    const caseId = await activeCase(f.A);
    await signIn(f.A.user.id);
    const path = `/cs/panel/pripady/${caseId}/dokumenty`;

    expect(await submit(generateDocumentAction, { caseId, type: "REMINDER", idempotencyKey: "u01-r" })).toBe(`${path}?generate=GENERATED`);
    expect(await documentsTab(caseId, { generate: "GENERATED" })).toContain("Dokument je připravený.");
    const reminder = await db.documentVersion.findFirstOrThrow({ where: { caseId, docType: "reminder" } });
    expect(reminder).toMatchObject({ origin: "GENERATED", authorUserId: f.A.user.id });
    expect(await stage(caseId)).toBe("ACTIVE");

    expect(await submit(sendReminderAction, { caseId, versionId: reminder.id, idempotencyKey: "u01-send-r" })).toBe(`${path}?send=SENT`);
    expect(await stage(caseId)).toBe("REMINDED");
    let html = await documentsTab(caseId);
    expect(button(html, "PRESUIT_DRAFT")).not.toMatch(DISABLED);

    expect(await submit(generateDocumentAction, { caseId, type: "PRESUIT_DRAFT", idempotencyKey: "u01-p" })).toBe(`${path}?generate=GENERATED`);
    expect(await stage(caseId)).toBe("PRESUIT_DRAFTED");
    html = await documentsTab(caseId);
    expect(button(html, "LAWSUIT_DRAFT")).toMatch(DISABLED);
    expect(reason(html, "LAWSUIT_DRAFT")).toBe("Předžalobní výzvu ještě nevydal advokát. Objednejte ji na záložce Advokát a po vydání ji odešlete dlužníkovi.");

    // The attorney side has its own screens; here its services stand in for the attorney's clicks.
    const draft = await db.documentVersion.findFirstOrThrow({ where: { caseId, docType: "presuit-draft" } });
    const user = await db.user.create({ data: { email: "advokat@u01.test", role: "ATTORNEY" } });
    const org = await db.organization.create({ data: { type: "COMPANY", legalName: "AK U01", countryCode: "CZ" } });
    await db.membership.create({ data: { userId: user.id, organizationId: org.id, role: "OWNER" } });
    await db.attorneyProfile.create({ data: { userId: user.id, cakNumber: "U01-1", firmName: org.legalName, status: "VERIFIED" } });
    const ordered = await orderLegalReview(f.A.user.id, caseId, { attorneyUserId: user.id, scope: "REVIEW_PRESUIT", docVersionIds: [draft.id] }, "sandbox");
    if (!ordered.ok) throw new Error(ordered.code);
    await respondToOrder(user.id, ordered.orderId, { decision: "ACCEPT", conflictFree: true }, "sandbox");
    const issued = await issueDocument(user.id, ordered.orderId, { type: "application/pdf", bytes: syntheticInvoicePdf("U01-VYZVA") }, "sandbox");
    if (!issued.ok) throw new Error(issued.code);

    await signIn(f.A.user.id);
    html = await documentsTab(caseId);
    expect(reason(html, "LAWSUIT_DRAFT")).toBe("Návrh žaloby navazuje na předžalobní výzvu vydanou advokátem a odeslanou dlužníkovi.");
    expect(await submit(sendPresuitAction, { caseId, versionId: issued.id, idempotencyKey: "u01-send-p" })).toBe(`${path}?presuit=SENT`);
    expect(await stage(caseId)).toBe("PRESUIT_SENT");

    expect(await submit(generateDocumentAction, { caseId, type: "LAWSUIT_DRAFT", idempotencyKey: "u01-l" })).toBe(`${path}?generate=GENERATED`);
    expect(await stage(caseId)).toBe("LAWSUIT_DRAFTED");
    const versions = await db.documentVersion.findMany({ where: { caseId, origin: "GENERATED" }, orderBy: { createdAt: "asc" }, select: { docType: true } });
    expect(versions.map((v) => v.docType)).toEqual(["reminder", "presuit-draft", "lawsuit-draft"]);
    expect(await db.auditLog.count({ where: { action: "document.generated", actorId: f.A.user.id, metadata: { path: ["caseId"], equals: caseId } } })).toBe(3);
  });

  it("a worker without the right is refused (FORBIDDEN) and nothing is written; once assigned, the worker generates", async () => {
    const caseId = await activeCase(f.A);
    await signIn(f.A_w.user.id);
    const path = `/cs/panel/pripady/${caseId}/dokumenty`;
    expect(await submit(generateDocumentAction, { caseId, type: "REMINDER", idempotencyKey: "u01-w1" })).toBe(`${path}?generate=FORBIDDEN`);
    expect(await db.documentVersion.count({ where: { caseId } })).toBe(0);
    await signIn(f.B.user.id);
    expect(await submit(generateDocumentAction, { caseId, type: "REMINDER", idempotencyKey: "u01-b1" })).toBe(`${path}?generate=NOT_FOUND`);
    expect(await db.documentVersion.count({ where: { caseId } })).toBe(0);

    await db.caseAssignment.create({ data: { caseId, userId: f.A_w.user.id } });
    await signIn(f.A_w.user.id);
    expect(button(await documentsTab(caseId), "REMINDER")).not.toMatch(DISABLED);
    expect(await submit(generateDocumentAction, { caseId, type: "REMINDER", idempotencyKey: "u01-w2" })).toBe(`${path}?generate=GENERATED`);
    expect(await db.documentVersion.count({ where: { caseId, docType: "reminder", authorUserId: f.A_w.user.id } })).toBe(1);
  });

  it("no repo rate for the statutory interest: the reminder button is disabled and names the missing rate", async () => {
    const caseId = await activeCase(f.A);
    await signIn(f.A.user.id);
    const rates = await db.repoRate.findMany();
    await db.repoRate.deleteMany();
    try {
      const html = await documentsTab(caseId);
      expect(button(html, "REMINDER")).toMatch(DISABLED);
      expect(reason(html, "REMINDER")).toBe("Chybí údaje: sazba pro výpočet úroku z prodlení (repo sazba ČNB).");
    } finally {
      await db.repoRate.createMany({ data: rates });
    }
  });

  it("the reminder only from ACTIVE (and again in REMINDED): in any other stage it is disabled with the reason and a click is refused", async () => {
    const caseId = await activeCase(f.A);
    await signIn(f.A.user.id);
    const path = `/cs/panel/pripady/${caseId}/dokumenty`;
    await db.case.update({ where: { id: caseId }, data: { manageStage: "REMINDED" } });
    expect(button(await documentsTab(caseId), "REMINDER")).not.toMatch(DISABLED);
    for (const s of ["PRESUIT_DRAFTED", "PRESUIT_SENT", "LAWSUIT_DRAFTED", "WITH_ATTORNEY", "PAID", "WRITTEN_OFF", "SOLD", "LEGACY"] as const) {
      await db.case.update({ where: { id: caseId }, data: { manageStage: s } });
      const html = await documentsTab(caseId);
      expect(button(html, "REMINDER"), s).toMatch(DISABLED);
      expect(reason(html, "REMINDER"), s).toBe("Upomínka se připravuje u aktivního případu, před dalšími kroky vymáhání.");
      expect(await submit(generateDocumentAction, { caseId, type: "REMINDER", idempotencyKey: `u01-ws-${s}` }), s).toBe(`${path}?generate=WRONG_STAGE`);
    }
    expect(await db.documentVersion.count({ where: { caseId } })).toBe(0);
  });

  it("a dispute: every button is disabled with the dispute reason and a click is refused", async () => {
    const caseId = await activeCase(f.A);
    await signIn(f.A.user.id);
    const path = `/cs/panel/pripady/${caseId}/dokumenty`;
    await db.case.update({ where: { id: caseId }, data: { disputeState: "DISPUTED" } });
    const html = await documentsTab(caseId);
    for (const type of ["REMINDER", "PRESUIT_DRAFT", "LAWSUIT_DRAFT"]) {
      expect(button(html, type), type).toMatch(DISABLED);
      expect(reason(html, type), type).toBe("Dlužník pohledávku rozporuje: další krok je pozastavený, dokud spor neukončíte.");
    }
    expect(await submit(generateDocumentAction, { caseId, type: "REMINDER", idempotencyKey: "u01-disp" })).toBe(`${path}?generate=DISPUTED`);
    expect(await db.documentVersion.count({ where: { caseId } })).toBe(0);
  });

  it("the card overview (SPRAVOVAT work on the case) offers the same buttons", async () => {
    const caseId = await activeCase(f.A);
    await signIn(f.A.user.id);
    const html = nbsp(renderToStaticMarkup(await OverviewPage({ params: Promise.resolve({ locale: "cs", id: caseId }), searchParams: Promise.resolve({}) } as never)));
    expect(html).toContain("Připravit dokument");
    expect(button(html, "REMINDER")).not.toMatch(DISABLED);
    expect(reason(html, "PRESUIT_DRAFT")).toBe("Návrh předžalobní výzvy navazuje na odeslanou upomínku.");
  });

  it("FREE plan: the pre-suit draft shows its one-off price; the click orders it once, a repeat charges nothing more", async () => {
    const caseId = await activeCase(f.C); // C has no subscription: FREE
    await signIn(f.C.user.id);
    const path = `/cs/panel/pripady/${caseId}/dokumenty`;
    expect(await submit(generateDocumentAction, { caseId, type: "REMINDER", idempotencyKey: "u01-c-r" })).toBe(`${path}?generate=GENERATED`);
    const reminder = await db.documentVersion.findFirstOrThrow({ where: { caseId, docType: "reminder" } });
    expect(await submit(sendReminderAction, { caseId, versionId: reminder.id, idempotencyKey: "u01-c-send" })).toBe(`${path}?send=SENT`);

    // No one-off price in Config.d6: the draft cannot be had on FREE.
    let html = await documentsTab(caseId);
    expect(button(html, "PRESUIT_DRAFT")).toMatch(DISABLED);
    expect(reason(html, "PRESUIT_DRAFT")).toBe("Dokument není ve vašem tarifu a nejde objednat zvlášť.");

    await db.config.create({
      data: { key: "d6", environment: "sandbox", status: "TEST", value: { graceDays: 7, packages: [], documents: [{ docType: "PRESUIT_DRAFT", price: "390.00", currency: "CZK", vatPct: "21.00" }] } },
    });
    html = await documentsTab(caseId);
    expect(button(html, "PRESUIT_DRAFT")).not.toMatch(DISABLED);
    expect(html).toContain("Návrh předžalobní výzvy: objednat za 390,00 Kč");
    expect(html).toMatch(/name="type" value="PRESUIT_DRAFT"\/><input type="hidden" name="idempotencyKey" value="[^"]+"\/><input type="hidden" name="order" value="1"\/>/);

    expect(await submit(generateDocumentAction, { caseId, type: "PRESUIT_DRAFT", idempotencyKey: "u01-c-p" })).toBe(`${path}?generate=ORDER_REQUIRED`);
    expect(await db.order.count({ where: { orgId: f.C.org.id } })).toBe(0);
    for (let i = 0; i < 2; i++) {
      expect(await submit(generateDocumentAction, { caseId, type: "PRESUIT_DRAFT", idempotencyKey: "u01-c-p", order: "1" })).toBe(`${path}?generate=GENERATED`);
    }
    expect(await db.order.count({ where: { orgId: f.C.org.id, kind: "ONE_OFF_DOCUMENT", ref: "PRESUIT_DRAFT" } })).toBe(1);
    expect(await db.feeCharge.count({ where: { payerOrgId: f.C.org.id, kind: "ONE_OFF_DOCUMENT" } })).toBe(1);
    expect(await db.documentVersion.count({ where: { caseId, docType: "presuit-draft" } })).toBe(1);
    expect(await stage(caseId)).toBe("PRESUIT_DRAFTED");
  });
});
