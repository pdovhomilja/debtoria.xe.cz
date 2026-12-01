import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { F1 } from "@/prisma/f1";
import { seedPriceList } from "@/prisma/price-list";
import { seedDocumentTemplates } from "@/prisma/document-templates";
import { createFixtures, type Fixtures } from "./fixtures";
import { decodeQrSvg } from "./qr";

// MinIO is the outside boundary: an in-memory bucket stands in for it. E-mail goes to the DB outbox.
const bucket = vi.hoisted(() => new Map<string, { content: Buffer; contentType: string }>());
vi.mock("@/lib/providers/storage", () => ({
  storage: {
    put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }),
    get: async (key: string) => bucket.get(key)!,
  },
}));
vi.mock("@/lib/env", () => ({
  env: { APP_ENV: "sandbox", APP_URL: "https://debtoria.test", PROVIDER_EMAIL: "outbox", SESSION_SECRET: "t33-secret-t33-secret-t33-secret-t33" },
}));
vi.mock("server-only", () => ({}));
const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined) }),
}));

const { createClaimCase, addClaimItem, confirmClaimItem, activateCase } = await import("@/lib/services/claims");
const { generateCaseDocument } = await import("@/lib/services/documents");
const { sendReminder } = await import("@/lib/services/dispatch");
const { resolveDocumentLink } = await import("@/lib/services/document-links");
const { resumeAfterDispute } = await import("@/lib/services/reminders");
const debtor = await import("@/lib/services/debtor");
const { issueDebtorToken } = await import("@/lib/domain/debtor-token");
const { sha256hex } = await import("@/lib/ids");
const { default: DebtorPage } = await import("@/app/[locale]/d/[token]/page");
const { default: OverviewPage } = await import("@/app/[locale]/(panel)/panel/pripady/[id]/page");

const ASOF = "2026-11-30";
const IBAN = "CZ6508000000192000145399";
const SENTINELS = { offer: "NABIDKA-SENTINEL-77", note: "POZNAMKA-SENTINEL-77", channel: "KANAL-SENTINEL-77" };
let f: Fixtures;
let caseId: string;
let token: string; // the reminder's QR token, as the debtor's phone reads it
let reference: string;

async function f1Case(): Promise<string> {
  const created = await createClaimCase(f.A.user.id, f.A.org.id, { debtor: { ...F1.debtor, email: "ucetni@modra-kotva.example" }, debtorKind: "BUSINESS" }, "sandbox");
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

// Generates and sends the reminder, then reads the token from the QR in the stored document.
async function sentReminderToken(id: string): Promise<string> {
  const r = await generateCaseDocument(f.A.user.id, id, "REMINDER", "sandbox", ASOF);
  if (!r.ok) throw new Error(r.code);
  const sent = await sendReminder(f.A.user.id, r.id, `send-${r.id}`, "sandbox");
  if (!sent.ok) throw new Error(sent.code);
  const v = await db.documentVersion.findUniqueOrThrow({ where: { id: r.id } });
  const svg = /<svg[\s\S]*?<\/svg>/.exec(bucket.get(v.objectKey)!.content.toString())![0];
  return decodeQrSvg(svg)!.replace("https://debtoria.test/q/", "");
}

const page = async (t: string, sp: Record<string, string> = {}) =>
  renderToStaticMarkup(await DebtorPage({ params: Promise.resolve({ locale: "cs", token: t }), searchParams: Promise.resolve(sp) }));

// The code is read from the e-mail the outbox holds for the debtor's recorded address.
async function otpGrant(t: string): Promise<string> {
  const sent = await debtor.sendDebtorOtp(t, "sandbox");
  if (!sent.ok) throw new Error(sent.code);
  const mail = await db.outboxEmail.findFirstOrThrow({ where: { to: "ucetni@modra-kotva.example", subject: { contains: "kód" } }, orderBy: { createdAt: "desc" } });
  const code = /\b(\d{6})\b/.exec(mail.text)![1];
  const verified = await debtor.verifyDebtorOtp(t, code, "sandbox");
  if (!verified.ok) throw new Error(verified.code);
  return verified.grant;
}

beforeAll(async () => {
  f = await createFixtures(db);
  await db.config.create({ data: { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } } });
  await seedPriceList(db);
  await seedDocumentTemplates(db);
  await db.subscription.create({
    data: { orgId: f.A.org.id, planCode: "SCALE", period: "MONTH", status: "TRIALING", trialEndsAt: new Date(Date.now() + 864e5), currentPeriodEnd: new Date(Date.now() + 864e5) },
  });
  caseId = await f1Case();
  const set = await debtor.setPayeeIban(f.A.user.id, caseId, "CZ65 0800 0000 1920 0014 5399", "sandbox");
  if (!set.ok) throw new Error(set.code);
  reference = (await db.case.findUniqueOrThrow({ where: { id: caseId } })).reference;
  token = await sentReminderToken(caseId);
  // What the owner keeps to itself: an offer, a channel message and a note.
  const offer = await db.offer.create({
    data: { caseId, type: "SELL", status: "PUBLISHED", summary: { headline: SENTINELS.offer }, evidenceLevel: "DOCUMENTED", publishedById: f.A.user.id },
  });
  const channel = await db.channel.create({ data: { offerId: offer.id, counterpartyOrgId: f.B.org.id } });
  await db.message.create({ data: { channelId: channel.id, authorOrgId: f.B.org.id, authorUserId: f.B.user.id, kind: "FREE", body: SENTINELS.channel, moderation: "APPROVED" } });
  await db.caseNote.create({ data: { caseId, authorId: f.A.user.id, body: SENTINELS.note } });
});

describe("payee account (B10)", () => {
  it("is stored normalised and audited; a bad IBAN, a worker or another firm is refused", async () => {
    expect((await db.case.findUniqueOrThrow({ where: { id: caseId } })).payeeIban).toBe(IBAN);
    expect(await db.auditLog.count({ where: { action: "case.payee_iban", entityId: caseId } })).toBe(1);
    expect(await debtor.setPayeeIban(f.A.user.id, caseId, "CZ5955000000001265098001", "sandbox")).toEqual({ ok: false, code: "INVALID" });
    expect(await debtor.setPayeeIban(f.A_w.user.id, caseId, IBAN, "sandbox")).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await debtor.setPayeeIban(f.Z.user.id, caseId, IBAN, "sandbox")).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });
});

describe("T33 restricted debtor page", () => {
  it("the reminder's QR sends an anonymous reader to the debtor page", async () => {
    expect(await resolveDocumentLink(null, token)).toEqual({ kind: "debtor" });
  });

  it("D sees the letter data and the payment instructions, and no offer, channel or note", async () => {
    const html = (await page(token)).replace(/\s/g, " ");
    expect(html).toContain(reference);
    expect(html).toContain((await db.organization.findUniqueOrThrow({ where: { id: f.A.org.id } })).legalName);
    for (const inv of F1.invoices) expect(html).toContain(`${inv.sourceId}-${caseId}`);
    expect(html).toContain("400 000,00");
    expect(html).toContain("CZ65 0800 0000 1920 0014 5399");
    // VS = the digits of the reference
    expect(html).toContain(reference.replace(/\D/g, "").slice(-10));
    const svg = /<svg[\s\S]*?<\/svg>/.exec(html)![0];
    expect(decodeQrSvg(svg)).toBe(`SPD*1.0*ACC:${IBAN}*AM:400000.00*CC:CZK*MSG:${reference}*X-VS:${reference.replace(/\D/g, "").slice(-10)}`);
    for (const s of Object.values(SENTINELS)) expect(html).not.toContain(s);
    expect(html).not.toContain(f.B.org.id);
    // Every link on the page stays on the debtor page.
    for (const [, href] of html.matchAll(/href="([^"]+)"/g)) expect(href.startsWith(`/cs/d/${token}`)).toBe(true);
  });

  it("D 'pays' → one PaymentNotice; the balance is unchanged and there is no DebtorPayment; a double click is one notice", async () => {
    expect(await debtor.notifyDebtorPayment(token, "sandbox")).toEqual({ ok: true });
    expect(await debtor.notifyDebtorPayment(token, "sandbox")).toEqual({ ok: true, replay: true });
    const notices = await db.paymentNotice.findMany({ where: { caseId } });
    expect(notices).toHaveLength(1);
    expect(notices[0].amount.toString()).toBe("400000");
    expect(await db.payment.count()).toBe(0);
    expect((await debtor.readDebtorLetter(token))!.total).toBe("400000.00");
    expect(await db.auditLog.count({ where: { action: "debtor.payment_notice", entityId: notices[0].id } })).toBe(1);
  });

  it("instalments, dispute and documents need the e-mail code", async () => {
    expect(await debtor.requestInstalments(token, null, { instalments: 4, message: "Prosím o 4 splátky" }, "sandbox")).toEqual({ ok: false, code: "OTP_REQUIRED" });
    expect(await debtor.disputeDebt(token, "made-up-grant", { message: "x" }, "sandbox")).toEqual({ ok: false, code: "OTP_REQUIRED" });
    expect(await debtor.debtorDocuments(token, undefined)).toEqual({ ok: false, code: "OTP_REQUIRED" });
    expect(await db.debtorRequest.count()).toBe(0);
    const html = await page(token);
    expect(html).toContain("Poslat kód");
    expect(html).not.toContain('name="instalments"');
  });

  it("the code goes only to the debtor's recorded address; a wrong code counts, five wrong codes lock it", async () => {
    const sent = await debtor.sendDebtorOtp(token, "sandbox");
    expect(sent).toEqual({ ok: true });
    const mail = await db.outboxEmail.findFirstOrThrow({ where: { subject: { contains: "kód" } }, orderBy: { createdAt: "desc" } });
    expect(mail.to).toBe("ucetni@modra-kotva.example");
    const code = /\b(\d{6})\b/.exec(mail.text)![1];
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 4; i++) expect(await debtor.verifyDebtorOtp(token, wrong, "sandbox")).toEqual({ ok: false, code: "WRONG_CODE" });
    expect(await debtor.verifyDebtorOtp(token, wrong, "sandbox")).toEqual({ ok: false, code: "LOCKED" });
    expect(await debtor.verifyDebtorOtp(token, code, "sandbox")).toEqual({ ok: false, code: "LOCKED" });
    // A third code within 15 minutes is the last one.
    expect(await debtor.sendDebtorOtp(token, "sandbox")).toEqual({ ok: true });
    expect(await debtor.sendDebtorOtp(token, "sandbox")).toEqual({ ok: true });
    expect(await debtor.sendDebtorOtp(token, "sandbox")).toEqual({ ok: false, code: "TOO_MANY" });
    await db.debtorOtp.updateMany({ where: { caseId }, data: { createdAt: new Date(Date.now() - 16 * 60_000) } });
  });

  it("D requests instalments → a request on the card, no schedule created", async () => {
    const grant = await otpGrant(token);
    const before = { promises: await db.promiseToPay.count(), docs: await db.generatedDocument.count(), sig: await db.signatureRequest.count() };
    expect(await debtor.requestInstalments(token, grant, { instalments: 4, message: "Prosím o 4 splátky" }, "sandbox")).toEqual({ ok: true });
    expect(await db.debtorRequest.findMany({ where: { caseId }, select: { kind: true, instalments: true } })).toEqual([{ kind: "INSTALMENTS", instalments: 4 }]);
    expect({ promises: await db.promiseToPay.count(), docs: await db.generatedDocument.count(), sig: await db.signatureRequest.count() }).toEqual(before);
    expect(await debtor.requestInstalments(token, grant, { instalments: 40, message: "x" }, "sandbox")).toEqual({ ok: false, code: "INVALID" });
  });

  it("D disputes → disputeState = DISPUTED and the reminder can no longer be sent", async () => {
    jar.set("debtor_grant", await otpGrant(token));
    const html = await page(token);
    expect(html).toContain('name="instalments"');
    expect(await debtor.disputeDebt(token, jar.get("debtor_grant"), { message: "Zboží jsem vrátil" }, "sandbox")).toEqual({ ok: true });
    expect((await db.case.findUniqueOrThrow({ where: { id: caseId } })).disputeState).toBe("DISPUTED");
    expect(await db.auditLog.count({ where: { action: "debtor.disputed" } })).toBe(1);
    const v = await db.documentVersion.findFirstOrThrow({ where: { caseId, docType: "reminder" } });
    expect(await sendReminder(f.A.user.id, v.id, "after-dispute", "sandbox")).toEqual({ ok: false, code: "DISPUTED" });
  });

  it("with the code D sees and downloads only the documents sent to them", async () => {
    const grant = jar.get("debtor_grant")!;
    const docs = await debtor.debtorDocuments(token, grant);
    const sent = await db.documentVersion.findFirstOrThrow({ where: { caseId, docType: "reminder" } });
    expect(docs.ok && docs.value.map((d) => d.id)).toEqual([sent.id]);
    const file = await debtor.debtorDocumentFile(token, grant, sent.id, "sandbox");
    expect(file.ok && file.content.equals(bucket.get(sent.objectKey)!.content)).toBe(true);
    // An owner-only version of the same case is not the debtor's.
    const draft = await generateCaseDocument(f.A.user.id, caseId, "CLAIM_STATEMENT", "sandbox", ASOF);
    if (!draft.ok) throw new Error(draft.code);
    expect(await debtor.debtorDocumentFile(token, grant, draft.id, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    const html = await page(token);
    expect(html).toContain(`/cs/d/${token}/dokument/${sent.id}`);
    expect(html).not.toContain(draft.id);
  });

  it("a grant opens only its own case", async () => {
    const other = await f1Case();
    const otherToken = await sentReminderToken(other);
    const grant = jar.get("debtor_grant")!;
    expect(await debtor.requestInstalments(otherToken, grant, { instalments: 3, message: "x" }, "sandbox")).toEqual({ ok: false, code: "OTP_REQUIRED" });
    expect(await debtor.debtorDocuments(otherToken, grant)).toEqual({ ok: false, code: "OTP_REQUIRED" });
  });

  it("everything lands on the owner's card", async () => {
    const sessionId = (await db.session.create({ data: { userId: f.A.user.id, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
    jar.set("session", sessionId);
    const html = renderToStaticMarkup(await OverviewPage({ params: Promise.resolve({ locale: "cs", id: caseId }), searchParams: Promise.resolve({}) } as never)).replace(/\s/g, " ");
    jar.delete("session");
    expect(html).toContain("Dlužník oznámil platbu 400 000,00");
    expect(html).toContain("Žádost o splátky (4×)");
    expect(html).toContain("Prosím o 4 splátky");
    expect(html).toContain("Námitka dlužníka");
    expect(html).toContain("Zboží jsem vrátil");
    // Another firm reads nothing.
    expect(await debtor.debtorActivity(f.Z.user.id, caseId)).toMatchObject({ ok: false });
  });

  it("D's token with another case ID, an unknown token or the internal channel's ID → 404", async () => {
    const legacy = issueDebtorToken(caseId, 7, "t33-secret-t33-secret-t33-secret-t33");
    await db.debtorAccessToken.create({ data: { caseId, tokenHash: sha256hex(legacy), expiresAt: new Date(Date.now() + 864e5) } });
    expect((await debtor.readDebtorLetter(legacy))?.reference).toBe(reference);
    const other = await db.case.findFirstOrThrow({ where: { id: { not: caseId }, ownerOrgId: f.A.org.id } });
    const [, exp, sig] = legacy.split(".");
    const swapped = `${Buffer.from(other.id).toString("base64url")}.${exp}.${sig}`;
    const channel = await db.channel.findFirstOrThrow();
    for (const bad of [swapped, "nonsense", channel.id, channel.offerId, caseId]) {
      expect(await debtor.readDebtorLetter(bad)).toBeNull();
      await expect(page(bad)).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
      expect(await debtor.notifyDebtorPayment(bad, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    }
  });

  it("a superseded letter's QR shows only 'nahrazeno' and opens nothing", async () => {
    // D disputed above, and a dispute blocks a new reminder: the owner resumes first.
    expect(await resumeAfterDispute(f.A.user.id, caseId, "Dlužník doložil omyl, pokračujeme.", "sandbox")).toEqual({ ok: true });
    expect(await generateCaseDocument(f.A.user.id, caseId, "REMINDER", "sandbox", ASOF)).toMatchObject({ ok: true });
    expect(await resolveDocumentLink(null, token)).toEqual({ kind: "superseded" });
    expect(await debtor.readDebtorLetter(token)).toBeNull();
  });

  it("the sandbox never produces a DebtorPayment", async () => {
    expect(await db.payment.count()).toBe(0);
  });
});
