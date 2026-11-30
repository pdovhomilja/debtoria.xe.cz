import { beforeAll, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { F1 } from "@/prisma/f1";
import { seedPriceList } from "@/prisma/price-list";
import { seedDocumentTemplates } from "@/prisma/document-templates";
import { createFixtures, type Fixtures } from "./fixtures";

// MinIO is the outside boundary: an in-memory bucket stands in for it.
const bucket = vi.hoisted(() => new Map<string, { content: Buffer; contentType: string }>());
vi.mock("@/lib/providers/storage", () => ({
  storage: {
    put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }),
    get: async (key: string) => bucket.get(key)!,
  },
}));
// EMAIL_WEBHOOK_SECRET: a made-up Standard Webhooks secret (whsec_ + base64 key) for the bounce webhook tests (E02).
const WEBHOOK_SECRET = vi.hoisted(() => "whsec_" + Buffer.from("debtoria-e02-test-signing-key-32b").toString("base64"));
vi.mock("@/lib/env", () => ({ env: { APP_ENV: "sandbox", APP_URL: "https://debtoria.test", PROVIDER_EMAIL: "outbox", EMAIL_WEBHOOK_SECRET: WEBHOOK_SECRET } }));
vi.mock("server-only", () => ({}));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { createClaimCase, addClaimItem, confirmClaimItem, activateCase } = await import("@/lib/services/claims");
const { generateCaseDocument } = await import("@/lib/services/documents");
const { sendReminder } = await import("@/lib/services/dispatch");
const { default: OutboxPage } = await import("@/app/[locale]/admin/outbox/page");
const { default: DocumentsPage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/dokumenty/page");
const { POST: bounceWebhook } = await import("@/app/api/email/bounce/route");

async function signIn(userId: string) {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
}

const ASOF = "2026-11-30";
const DEBTOR_EMAIL = "ucetni@modra-kotva.example";
let f: Fixtures;

async function f1Case(debtor: Record<string, unknown> = { ...F1.debtor, email: DEBTOR_EMAIL }): Promise<string> {
  const created = await createClaimCase(f.A.user.id, f.A.org.id, { debtor: debtor as typeof F1.debtor, debtorKind: "BUSINESS" }, "sandbox");
  if (!created.ok) throw new Error(created.code);
  for (const inv of F1.invoices) {
    const added = await addClaimItem(f.A.user.id, created.caseId, { ...inv, sourceId: `${inv.sourceId}-${created.caseId}` }, null, "sandbox");
    if (!added.ok) throw new Error(added.code);
    await confirmClaimItem(f.A.user.id, added.itemId, "sandbox");
  }
  const activated = await activateCase(f.A.user.id, created.caseId, "sandbox");
  if (!activated.ok) throw new Error(activated.code);
  return created.caseId;
}

async function reminderOn(caseId: string): Promise<string> {
  const r = await generateCaseDocument(f.A.user.id, caseId, "REMINDER", "sandbox", ASOF);
  if (!r.ok) throw new Error(r.code);
  return r.id;
}

const stage = async (caseId: string) => (await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { manageStage: true } })).manageStage;

beforeAll(async () => {
  f = await createFixtures(db);
  await db.config.create({ data: { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } } });
  await seedPriceList(db);
  await seedDocumentTemplates(db);
  await db.subscription.create({
    data: { orgId: f.A.org.id, planCode: "SCALE", period: "MONTH", status: "TRIALING", trialEndsAt: new Date(Date.now() + 864e5), currentPeriodEnd: new Date(Date.now() + 864e5) },
  });
});

describe("Odeslat upomínku (B09)", () => {
  it("the owner's click sends exactly one outbox message, writes one ACCEPTED Dispatch with the version's hash and moves ACTIVE → REMINDED", async () => {
    const caseId = await f1Case();
    const versionId = await reminderOn(caseId);
    expect(await db.dispatch.count()).toBe(0); // generating sends nothing

    const r = await sendReminder(f.A.user.id, versionId, "click-1", "sandbox");
    if (!r.ok) throw new Error(r.code);

    const version = await db.documentVersion.findUniqueOrThrow({ where: { id: versionId } });
    const dispatches = await db.dispatch.findMany({ where: { documentVersionId: versionId } });
    expect(dispatches).toHaveLength(1);
    const outbox = await db.outboxEmail.findMany({ where: { to: DEBTOR_EMAIL } });
    expect(outbox).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({
      channel: "EMAIL",
      recipient: DEBTOR_EMAIL,
      contentSha256: version.sha256,
      status: "ACCEPTED",
      providerRef: outbox[0].id,
      idempotencyKey: "click-1",
    });
    // The first contact also carries the GDPR art. 14 notice (E06), second.
    expect((outbox[0].attachments as unknown[])[0]).toEqual(expect.objectContaining({ sha256: version.sha256 }));
    expect(await stage(caseId)).toBe("REMINDED");
    expect(await db.auditLog.count({ where: { action: "reminder.sent", entityId: dispatches[0].id, actingForOrgId: f.A.org.id } })).toBe(1);
  });
});

describe("GDPR art. 14 notice at the first debtor contact (E06)", () => {
  const attachmentsOf = async (key: string) => (await db.outboxEmail.findUniqueOrThrow({ where: { idempotencyKey: key } })).attachments as { filename: string; sha256: string }[];

  it("the first Dispatch to the debtor carries the notice as a second attachment and records which notice went out", async () => {
    const caseId = await f1Case();
    const versionId = await reminderOn(caseId);
    const r = await sendReminder(f.A.user.id, versionId, "gdpr-first", "sandbox");
    if (!r.ok) throw new Error(r.code);

    const dispatch = await db.dispatch.findUniqueOrThrow({ where: { id: r.dispatchId } });
    expect(dispatch.gdprNoticeId).not.toBeNull();
    const notice = await db.generatedDocument.findUniqueOrThrow({ where: { id: dispatch.gdprNoticeId! } });
    expect(notice).toMatchObject({ caseId, type: "GDPR_NOTICE", language: "CS" });

    const attachments = await attachmentsOf("gdpr-first");
    expect(attachments).toHaveLength(2);
    expect(attachments[1]).toMatchObject({ sha256: notice.sha256, filename: expect.stringMatching(/^pouceni-gdpr-.+\.html$/) });
    // The notice names the controller (the owner firm) and the data subject (the debtor).
    const html = bucket.get(notice.objectKey)!.content.toString("utf8");
    expect(html).toContain("Poučení o zpracování osobních údajů");
    expect(html).toContain(F1.debtor.name);
    expect(html).toContain(f.A.org.legalName);
  });

  it("later Dispatches on the same case carry no second notice", async () => {
    const caseId = await f1Case();
    const versionId = await reminderOn(caseId);
    await sendReminder(f.A.user.id, versionId, "gdpr-once-1", "sandbox");
    const r = await sendReminder(f.A.user.id, versionId, "gdpr-once-2", "sandbox");
    if (!r.ok) throw new Error(r.code);
    expect(await attachmentsOf("gdpr-once-2")).toHaveLength(1);
    expect((await db.dispatch.findUniqueOrThrow({ where: { id: r.dispatchId } })).gdprNoticeId).toBeNull();
    expect(await db.generatedDocument.count({ where: { caseId, type: "GDPR_NOTICE" } })).toBe(1);
  });

  it("a first send that failed did not reach the debtor: the next send carries the notice again", async () => {
    const caseId = await f1Case();
    const versionId = await reminderOn(caseId);
    await sendReminder(f.A.user.id, versionId, "gdpr-down", "sandbox", { name: "down", send: async () => Promise.reject(new Error("x")) });
    const r = await sendReminder(f.A.user.id, versionId, "gdpr-after-down", "sandbox");
    if (!r.ok) throw new Error(r.code);
    expect(await attachmentsOf("gdpr-after-down")).toHaveLength(2);
    expect(await db.generatedDocument.count({ where: { caseId, type: "GDPR_NOTICE" } })).toBe(1);
  });

  it("the card's Dokumenty tab shows that the notice went with the send", async () => {
    const caseId = await f1Case();
    const versionId = await reminderOn(caseId);
    await sendReminder(f.A.user.id, versionId, "gdpr-card-1", "sandbox");
    await sendReminder(f.A.user.id, versionId, "gdpr-card-2", "sandbox");
    await signIn(f.A.user.id);
    const html = renderToStaticMarkup(await DocumentsPage({ params: Promise.resolve({ locale: "cs", id: caseId }), searchParams: Promise.resolve({}) }));
    expect(html.match(/data-gdpr-notice/g)).toHaveLength(1);
    expect(html).toContain("s poučením o zpracování osobních údajů (čl. 14 GDPR)");
  });
});

describe("Odeslat upomínku: once per click (B09)", () => {
  it("a double click (10 concurrent calls with one idempotency key) → one Dispatch, one outbox message", async () => {
    const caseId = await f1Case();
    const versionId = await reminderOn(caseId);
    const results = await Promise.all(Array.from({ length: 10 }, () => sendReminder(f.A.user.id, versionId, "double-click", "sandbox")));
    // One call sends; the repeats get the same Dispatch once it is ACCEPTED, or SENDING while it is QUEUED.
    expect(results.every((r) => r.ok || r.code === "SENDING")).toBe(true);
    expect(new Set(results.flatMap((r) => (r.ok ? [r.dispatchId] : []))).size).toBe(1);
    expect(await db.dispatch.count({ where: { documentVersionId: versionId } })).toBe(1);
    expect(await db.outboxEmail.count({ where: { idempotencyKey: "double-click" } })).toBe(1);
    expect(await db.auditLog.count({ where: { action: "reminder.sent", metadata: { path: ["documentVersionId"], equals: versionId } } })).toBe(1);
  });

  it("a second click (new key) sends again and leaves the stage at REMINDED", async () => {
    const caseId = await f1Case();
    const versionId = await reminderOn(caseId);
    expect(await sendReminder(f.A.user.id, versionId, "again-1", "sandbox")).toMatchObject({ ok: true });
    expect(await sendReminder(f.A.user.id, versionId, "again-2", "sandbox")).toMatchObject({ ok: true });
    expect(await db.dispatch.count({ where: { documentVersionId: versionId, status: "ACCEPTED" } })).toBe(2);
    expect(await stage(caseId)).toBe("REMINDED");
  });
});

describe("Odeslat upomínku: refusals send nothing (B09)", () => {
  async function nothingSent(versionId: string) {
    expect(await db.dispatch.count({ where: { documentVersionId: versionId } })).toBe(0);
    expect(await db.outboxEmail.count({ where: { idempotencyKey: { startsWith: `refused-${versionId}` } } })).toBe(0);
  }

  it("another firm → NOT_FOUND; a worker (even assigned) → FORBIDDEN; anonymous → UNAUTHENTICATED", async () => {
    const caseId = await f1Case();
    const versionId = await reminderOn(caseId);
    await db.caseAssignment.create({ data: { caseId, userId: f.A_w.user.id } });
    expect(await sendReminder(f.B.user.id, versionId, `refused-${versionId}-b`, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await sendReminder(f.A_w.user.id, versionId, `refused-${versionId}-w`, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await sendReminder(null, versionId, `refused-${versionId}-n`, "sandbox")).toEqual({ ok: false, code: "UNAUTHENTICATED" });
    expect(await sendReminder(f.A.user.id, "no-such-version", `refused-${versionId}-x`, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    await nothingSent(versionId);
    expect(await stage(caseId)).toBe("ACTIVE");
  });

  it("no debtor e-mail → NO_RECIPIENT; disputed → DISPUTED; a superseded version or a claim statement → NOT_SENDABLE", async () => {
    const noMail = await f1Case({ ...F1.debtor });
    const v1 = await reminderOn(noMail);
    expect(await sendReminder(f.A.user.id, v1, `refused-${v1}-1`, "sandbox")).toEqual({ ok: false, code: "NO_RECIPIENT" });
    await nothingSent(v1);

    const disputed = await f1Case();
    const v2 = await reminderOn(disputed);
    await db.case.update({ where: { id: disputed }, data: { disputeState: "DISPUTED" } });
    expect(await sendReminder(f.A.user.id, v2, `refused-${v2}-1`, "sandbox")).toEqual({ ok: false, code: "DISPUTED" });
    await nothingSent(v2);

    const caseId = await f1Case();
    const old = await reminderOn(caseId);
    await reminderOn(caseId);
    expect(await sendReminder(f.A.user.id, old, `refused-${old}-1`, "sandbox")).toEqual({ ok: false, code: "NOT_SENDABLE" });
    await nothingSent(old);
    const statement = await generateCaseDocument(f.A.user.id, caseId, "CLAIM_STATEMENT", "sandbox", ASOF);
    if (!statement.ok) throw new Error(statement.code);
    expect(await sendReminder(f.A.user.id, statement.id, `refused-${statement.id}-1`, "sandbox")).toEqual({ ok: false, code: "NOT_SENDABLE" });
    await nothingSent(statement.id);
    expect(await stage(caseId)).toBe("ACTIVE");
  });

  it("the provider fails → the Dispatch is FAILED, the stage stays ACTIVE, the result is SEND_FAILED", async () => {
    const caseId = await f1Case();
    const versionId = await reminderOn(caseId);
    const down = { name: "down", send: async () => Promise.reject(new Error("connection refused")) };
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await sendReminder(f.A.user.id, versionId, "down-1", "sandbox", down)).toEqual({ ok: false, code: "SEND_FAILED" });
    expect(await db.dispatch.findMany({ where: { documentVersionId: versionId } })).toEqual([expect.objectContaining({ status: "FAILED", providerRef: null })]);
    expect(await stage(caseId)).toBe("ACTIVE");
  });
});

describe("Odeslat upomínku: a repeated click reports the first send's outcome (B09 review)", () => {
  it("a repeat after a failed send → SEND_FAILED, nothing sent again", async () => {
    const caseId = await f1Case();
    const versionId = await reminderOn(caseId);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await sendReminder(f.A.user.id, versionId, "fail-then-repeat", "sandbox", { name: "down", send: async () => Promise.reject(new Error("x")) });
    expect(await sendReminder(f.A.user.id, versionId, "fail-then-repeat", "sandbox")).toEqual({ ok: false, code: "SEND_FAILED" });
    expect(await db.outboxEmail.count({ where: { idempotencyKey: "fail-then-repeat" } })).toBe(0);
    expect(await stage(caseId)).toBe("ACTIVE");
  });

  it("a repeat while the first send is still running → SENDING; the QUEUED Dispatch already has its audit row", async () => {
    const caseId = await f1Case();
    const versionId = await reminderOn(caseId);
    let repeat: unknown;
    let queuedAudits = -1;
    const slow = {
      name: "slow",
      send: async () => {
        const d = await db.dispatch.findUniqueOrThrow({ where: { idempotencyKey: "in-flight" } });
        queuedAudits = await db.auditLog.count({ where: { action: "reminder.queued", entityId: d.id, actingForOrgId: f.A.org.id } });
        repeat = await sendReminder(f.A.user.id, versionId, "in-flight", "sandbox");
        return { providerRef: "slow-1" };
      },
    };
    expect(await sendReminder(f.A.user.id, versionId, "in-flight", "sandbox", slow)).toMatchObject({ ok: true });
    expect(repeat).toEqual({ ok: false, code: "SENDING" });
    expect(queuedAudits).toBe(1);
    expect(await sendReminder(f.A.user.id, versionId, "in-flight", "sandbox")).toMatchObject({ ok: true, replay: true });
  });
});

describe("dispatch evidence in the evidence list (B08 → B09)", () => {
  it("a dispatch is dated by its Prague day (00:30 Prague = 23:30 UTC the day before)", async () => {
    const caseId = await f1Case();
    const versionId = await reminderOn(caseId);
    const sent = await sendReminder(f.A.user.id, versionId, "prague-day", "sandbox");
    if (!sent.ok) throw new Error(sent.code);
    await db.dispatch.update({ where: { id: sent.dispatchId }, data: { at: new Date("2026-11-29T23:30:00Z") } });
    const list = await generateCaseDocument(f.A.user.id, caseId, "EVIDENCE_LIST", "sandbox", ASOF);
    if (!list.ok) throw new Error(list.code);
    const v = await db.documentVersion.findUniqueOrThrow({ where: { id: list.id } });
    const html = bucket.get(v.objectKey)!.content.toString("utf8");
    expect(html).toMatch(new RegExp(`<tr><td>30\\.\\s?11\\.\\s?2026</td><td>Upomínka</td><td>${versionId}</td>`));
  });


  it("the evidence list records the sent reminder: date, recipient, version and content hash; failed sends are not evidence", async () => {
    const caseId = await f1Case();
    const versionId = await reminderOn(caseId);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await sendReminder(f.A.user.id, versionId, "ev-down", "sandbox", { name: "down", send: async () => Promise.reject(new Error("x")) });
    const sent = await sendReminder(f.A.user.id, versionId, "ev-ok", "sandbox");
    if (!sent.ok) throw new Error(sent.code);
    const d = await db.dispatch.findUniqueOrThrow({ where: { id: sent.dispatchId } });

    const list = await generateCaseDocument(f.A.user.id, caseId, "EVIDENCE_LIST", "sandbox", ASOF);
    if (!list.ok) throw new Error(list.code);
    const v = await db.documentVersion.findUniqueOrThrow({ where: { id: list.id } });
    const html = bucket.get(v.objectKey)!.content.toString("utf8");
    expect(html).not.toContain("Záznamy o odeslání: žádné");
    expect(html).toContain(`<td>Upomínka</td><td>${versionId}</td><td>e-mail</td><td>${DEBTOR_EMAIL}</td>`);
    expect(html).toContain(d.contentSha256);
    expect(html.match(/<td>e-mail<\/td>/g)).toHaveLength(1); // the FAILED attempt is not listed
  });
});

describe("screens (B09)", () => {
  it("/admin/outbox shows support the sandbox message: recipient, subject, text and the attachment hash; others are redirected", async () => {
    const caseId = await f1Case();
    const versionId = await reminderOn(caseId);
    const sent = await sendReminder(f.A.user.id, versionId, "screen-1", "sandbox");
    if (!sent.ok) throw new Error(sent.code);
    const version = await db.documentVersion.findUniqueOrThrow({ where: { id: versionId } });
    const reference = (await db.case.findUniqueOrThrow({ where: { id: caseId } })).reference;

    await signIn(f.S.user.id);
    const html = renderToStaticMarkup(await OutboxPage({ params: Promise.resolve({ locale: "cs" }), searchParams: Promise.resolve({}) }));
    expect(html).toContain(DEBTOR_EMAIL);
    expect(html).toContain(`Upomínka ${reference}`);
    expect(html).toContain(version.sha256);

    await signIn(f.A.user.id);
    await expect(OutboxPage({ params: Promise.resolve({ locale: "cs" }), searchParams: Promise.resolve({}) })).rejects.toMatchObject({ digest: expect.stringContaining("NEXT_REDIRECT") });
  });

  it("the Dokumenty tab offers the owner \"Odeslat upomínku\" for the current reminder with a fresh idempotency key, and lists the dispatch", async () => {
    const caseId = await f1Case();
    const versionId = await reminderOn(caseId);
    await signIn(f.A.user.id);
    const render = async () => renderToStaticMarkup(await DocumentsPage({ params: Promise.resolve({ locale: "cs", id: caseId }), searchParams: Promise.resolve({}) }));
    const before = await render();
    expect(before).toContain("Odeslat upomínku");
    expect(before).toMatch(new RegExp(`name="versionId"[^>]*value="${versionId}"|value="${versionId}"[^>]*name="versionId"`));
    expect(before).toMatch(/name="idempotencyKey"/);
    expect(await db.dispatch.count({ where: { documentVersionId: versionId } })).toBe(0); // showing the button sends nothing

    await sendReminder(f.A.user.id, versionId, "screen-2", "sandbox");
    const after = await render();
    expect(after).toContain(DEBTOR_EMAIL);
    expect(after).toContain("Přijato");
    expect(after).not.toContain("Nejdříve lze podat");
  });

  it("a sent pre-suit demand shows \"Nejdříve lze podat\" = sent + 7 days (§ 142a; B15 sends it, a row stands in here)", async () => {
    const caseId = await f1Case();
    await db.case.update({ where: { id: caseId }, data: { manageStage: "REMINDED" } });
    const presuit = await generateCaseDocument(f.A.user.id, caseId, "PRESUIT_DRAFT", "sandbox", ASOF);
    if (!presuit.ok) throw new Error(presuit.code);
    const v = await db.documentVersion.findUniqueOrThrow({ where: { id: presuit.id } });
    await db.dispatch.create({
      data: { documentVersionId: v.id, channel: "EMAIL", recipient: DEBTOR_EMAIL, contentSha256: v.sha256, status: "ACCEPTED", providerRef: "stand-in", idempotencyKey: "presuit-1", at: new Date("2026-11-30T10:00:00Z") },
    });
    await signIn(f.A.user.id);
    const html = renderToStaticMarkup(await DocumentsPage({ params: Promise.resolve({ locale: "cs", id: caseId }), searchParams: Promise.resolve({}) }));
    expect(html.replace(/\s/g, " ")).toContain("Nejdříve lze podat: 7. 12. 2026");
  });
});

// Bounces (E02): the provider's webhook (Resend format, signed the Standard Webhooks / Svix way) finds the
// Dispatch by its providerRef (the SMTP Message-ID). The fixture is Resend's documented email.bounced payload.
const bounceFixture = JSON.parse(readFileSync("tests/fixtures/resend/email-bounced.json", "utf8"));

function signedWebhook(event: unknown, { secret = WEBHOOK_SECRET, at = Date.now() } = {}): Request {
  const body = JSON.stringify(event);
  const id = `msg_${Math.random().toString(36).slice(2)}`;
  const ts = String(Math.floor(at / 1000));
  const key = Buffer.from(secret.slice("whsec_".length), "base64");
  const sig = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64");
  return new Request("https://debtoria.test/api/email/bounce", {
    method: "POST",
    headers: { "content-type": "application/json", "svix-id": id, "svix-timestamp": ts, "svix-signature": `v1,${sig}` },
    body,
  });
}

const eventFor = (providerRef: string, type = "email.bounced") => ({ ...bounceFixture, type, data: { ...bounceFixture.data, message_id: providerRef } });

async function sentReminder(key: string) {
  const caseId = await f1Case();
  const versionId = await reminderOn(caseId);
  const sent = await sendReminder(f.A.user.id, versionId, key, "sandbox");
  if (!sent.ok) throw new Error(sent.code);
  return { caseId, versionId, dispatch: await db.dispatch.findUniqueOrThrow({ where: { id: sent.dispatchId } }) };
}

describe("bounces (E02)", () => {
  it("a bounce fixture → BOUNCED on the right Dispatch only, one audit row, and the card shows \"Nedoručeno\"", async () => {
    const hit = await sentReminder("bounce-hit");
    const other = await sentReminder("bounce-other");

    const res = await bounceWebhook(signedWebhook(eventFor(hit.dispatch.providerRef!)));
    expect(res.status).toBe(200);

    expect((await db.dispatch.findUniqueOrThrow({ where: { id: hit.dispatch.id } })).status).toBe("BOUNCED");
    expect((await db.dispatch.findUniqueOrThrow({ where: { id: other.dispatch.id } })).status).toBe("ACCEPTED");
    expect(await db.auditLog.count({ where: { action: "email.bounced", entityId: hit.dispatch.id } })).toBe(1);

    await signIn(f.A.user.id);
    const html = renderToStaticMarkup(await DocumentsPage({ params: Promise.resolve({ locale: "cs", id: hit.caseId }), searchParams: Promise.resolve({}) }));
    expect(html).toContain("Nedoručeno");
    expect(html).not.toContain("Přijato");
  });

  it("a wrong secret, a stale timestamp or a changed body → 401 and nothing changes; a repeat and an unknown Message-ID change nothing", async () => {
    const { dispatch } = await sentReminder("bounce-refused");
    const event = eventFor(dispatch.providerRef!);
    expect((await bounceWebhook(signedWebhook(event, { secret: "whsec_" + Buffer.from("someone-else").toString("base64") }))).status).toBe(401);
    expect((await bounceWebhook(signedWebhook(event, { at: Date.now() - 10 * 60_000 }))).status).toBe(401);
    const tampered = signedWebhook(eventFor("<other@debtoria.test>"));
    const forged = new Request(tampered.url, { method: "POST", headers: tampered.headers, body: JSON.stringify(event) });
    expect((await bounceWebhook(forged)).status).toBe(401);
    expect((await db.dispatch.findUniqueOrThrow({ where: { id: dispatch.id } })).status).toBe("ACCEPTED");

    expect((await bounceWebhook(signedWebhook(event))).status).toBe(200);
    expect((await bounceWebhook(signedWebhook(event))).status).toBe(200); // the provider retries
    expect(await db.auditLog.count({ where: { action: "email.bounced", entityId: dispatch.id } })).toBe(1);

    const before = await db.dispatch.findMany({ orderBy: { id: "asc" }, select: { id: true, status: true } });
    const unknown = await bounceWebhook(signedWebhook(eventFor("<not-ours@elsewhere.example>")));
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toMatchObject({ matched: false });
    const delivered = await bounceWebhook(signedWebhook(eventFor(dispatch.providerRef!, "email.delivered")));
    expect(await delivered.json()).toMatchObject({ ignored: true });
    expect(await db.dispatch.findMany({ orderBy: { id: "asc" }, select: { id: true, status: true } })).toEqual(before);
  });

  it("a complaint → BOUNCED too; a delivered e-mail that bounces later → BOUNCED; a FAILED one stays FAILED", async () => {
    const complained = await sentReminder("complaint-1");
    await bounceWebhook(signedWebhook(eventFor(complained.dispatch.providerRef!, "email.complained")));
    expect((await db.dispatch.findUniqueOrThrow({ where: { id: complained.dispatch.id } })).status).toBe("BOUNCED");

    const late = await sentReminder("late-bounce");
    await db.dispatch.update({ where: { id: late.dispatch.id }, data: { status: "DELIVERED" } });
    await bounceWebhook(signedWebhook(eventFor(late.dispatch.providerRef!)));
    expect((await db.dispatch.findUniqueOrThrow({ where: { id: late.dispatch.id } })).status).toBe("BOUNCED");

    const failed = await sentReminder("failed-then-bounce");
    await db.dispatch.update({ where: { id: failed.dispatch.id }, data: { status: "FAILED" } });
    await bounceWebhook(signedWebhook(eventFor(failed.dispatch.providerRef!)));
    expect((await db.dispatch.findUniqueOrThrow({ where: { id: failed.dispatch.id } })).status).toBe("FAILED");
  });

  it("a bounce never counts as delivery: not in the evidence list, no debtor link, no § 142a filing day", async () => {
    const { caseId, versionId, dispatch } = await sentReminder("bounce-evidence");
    await bounceWebhook(signedWebhook(eventFor(dispatch.providerRef!)));
    const list = await generateCaseDocument(f.A.user.id, caseId, "EVIDENCE_LIST", "sandbox", ASOF);
    if (!list.ok) throw new Error(list.code);
    const v = await db.documentVersion.findUniqueOrThrow({ where: { id: list.id } });
    expect(bucket.get(v.objectKey)!.content.toString("utf8")).not.toContain(dispatch.contentSha256);
    const { SENT_TO_DEBTOR } = await import("@/lib/services/document-links");
    expect(await db.documentVersion.count({ where: { id: versionId, ...SENT_TO_DEBTOR } })).toBe(0);

    // A bounced pre-suit demand gives no earliest filing day (B15 sends it, a row stands in here).
    const presuitCase = await f1Case();
    await db.case.update({ where: { id: presuitCase }, data: { manageStage: "REMINDED" } });
    const presuit = await generateCaseDocument(f.A.user.id, presuitCase, "PRESUIT_DRAFT", "sandbox", ASOF);
    if (!presuit.ok) throw new Error(presuit.code);
    const pv = await db.documentVersion.findUniqueOrThrow({ where: { id: presuit.id } });
    await db.dispatch.create({
      data: { documentVersionId: pv.id, channel: "EMAIL", recipient: DEBTOR_EMAIL, contentSha256: pv.sha256, status: "ACCEPTED", providerRef: "<presuit-bounce@debtoria.test>", idempotencyKey: "presuit-bounce" },
    });
    await bounceWebhook(signedWebhook(eventFor("<presuit-bounce@debtoria.test>")));
    await signIn(f.A.user.id);
    const html = renderToStaticMarkup(await DocumentsPage({ params: Promise.resolve({ locale: "cs", id: presuitCase }), searchParams: Promise.resolve({}) }));
    expect(html).toContain("Nedoručeno");
    expect(html).not.toContain("Nejdříve lze podat");
  });
});

// The real adapter against a local SMTP sink (mailpit; CI starts it, see ci.yml). Mailpit's HTTP API
// shows what arrived, so the test reads the attachment back and hashes it.
const SMTP_TEST_URL = process.env.SMTP_TEST_URL;
const MAILPIT_API = process.env.MAILPIT_API;
describe.skipIf(!SMTP_TEST_URL || !MAILPIT_API)("SmtpEmailProvider against an SMTP sink (B09)", () => {
  it("delivers the message with the attachment byte for byte and returns the Message-ID", async () => {
    const { SmtpEmailProvider } = await import("@/lib/providers/smtp-email");
    const { sha256hex } = await import("@/lib/ids");
    const smtp = new SmtpEmailProvider({ url: SMTP_TEST_URL!, from: "Debtoria <upominky@debtoria.test>" });
    const content = Buffer.from(`<!doctype html><p>Upomínka ${Date.now()}</p>`, "utf8");
    const subject = `Upomínka CZ-TEST-${Date.now()}`;

    const { providerRef } = await smtp.send({
      to: DEBTOR_EMAIL,
      subject,
      text: "Dobrý den, v příloze upomínka.",
      attachments: [{ filename: "upominka.html", content, contentType: "text/html" }],
      idempotencyKey: "smtp-1",
    });
    expect(providerRef).toMatch(/^<.+@.+>$/);

    const list = (await (await fetch(`${MAILPIT_API}/api/v1/search?query=${encodeURIComponent(`subject:"${subject}"`)}`)).json()) as { messages: { ID: string }[] };
    expect(list.messages).toHaveLength(1);
    const msg = (await (await fetch(`${MAILPIT_API}/api/v1/message/${list.messages[0].ID}`)).json()) as {
      MessageID: string;
      Subject: string;
      To: { Address: string }[];
      From: { Address: string };
      Attachments: { PartID: string; FileName: string }[];
    };
    expect(`<${msg.MessageID}>`).toBe(providerRef);
    expect(msg).toMatchObject({ Subject: subject, To: [{ Address: DEBTOR_EMAIL }], From: { Address: "upominky@debtoria.test" } });
    expect(msg.Attachments).toHaveLength(1);
    const part = Buffer.from(await (await fetch(`${MAILPIT_API}/api/v1/message/${list.messages[0].ID}/part/${msg.Attachments[0].PartID}`)).arrayBuffer());
    expect(sha256hex(part)).toBe(sha256hex(content));
  });

  it("a server that is not there → the send rejects (sendReminder then records FAILED)", async () => {
    const { SmtpEmailProvider } = await import("@/lib/providers/smtp-email");
    const smtp = new SmtpEmailProvider({ url: "smtp://127.0.0.1:1", from: "upominky@debtoria.test" });
    await expect(smtp.send({ to: DEBTOR_EMAIL, subject: "x", text: "x", attachments: [], idempotencyKey: "smtp-2" })).rejects.toThrow();
  });
});
