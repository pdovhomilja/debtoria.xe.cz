import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { channelWorld, grantU1, sharedDoc, type ChannelWorld } from "./channel-setup";

// MinIO is the outside boundary: an in-memory bucket stands in for it.
const bucket = vi.hoisted(() => new Map<string, { content: Buffer; contentType: string }>());
vi.mock("@/lib/providers/storage", () => ({
  storage: {
    put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }),
    get: async (key: string) => {
      const o = bucket.get(key);
      if (!o) throw Object.assign(new Error("no such key"), { code: "NoSuchKey" });
      return o;
    },
  },
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));

const { sendStructured, sendFree, listMessages, readMessage, moderateMessage, moderationQueue } = await import("@/lib/services/channels");
const { uploadDocumentVersion, downloadDocumentVersion } = await import("@/lib/services/documents");
const { grantAssessment } = await import("@/lib/services/access-grants");
const { uploadRedactedVersion, redactionQueue, reviewRedaction, redactionFile } = await import("@/lib/services/redaction");

let w: ChannelWorld;

beforeAll(async () => {
  w = await channelWorld(db);
});

const seenBy = async (who: "A" | "B", channelId: string) => {
  const r = await listMessages(w.f[who].user.id, w.f[who].org.id, channelId);
  if (!r.ok) throw new Error(r.code);
  return r.messages.map((m) => m.id);
};

describe("T09 redaction and closed communication (channel)", () => {
  it("refuses free text and files before U1, from either side, and stores nothing", async () => {
    const { f, channel } = w;
    const doc = await sharedDoc(db, w, 1);
    expect(await sendFree(f.B.user.id, f.B.org.id, channel.B, { body: "Zavolejte mi" }, "sandbox")).toEqual({ ok: false, code: "STRUCTURED_ONLY" });
    expect(await sendFree(f.A.user.id, f.A.org.id, channel.B, { attachmentDocVersionId: doc.id }, "sandbox")).toEqual({ ok: false, code: "STRUCTURED_ONLY" });
    expect(await sendStructured(f.B.user.id, f.B.org.id, channel.B, { type: "QUESTION", values: { question: "+420 777 123 456" } }, "sandbox")).toEqual({
      ok: false,
      code: "INVALID_STRUCTURED",
    });
    expect(await db.message.count()).toBe(0);
  });

  it("an expired or revoked grant is not U1", async () => {
    const { f, channel } = w;
    await grantU1(db, w, f.B.org.id, new Date(Date.now() - 1000));
    const revoked = await grantU1(db, w, f.B.org.id);
    await db.accessGrant.update({ where: { id: revoked.id }, data: { revokedAt: new Date() } });
    expect(await sendFree(f.B.user.id, f.B.org.id, channel.B, { body: "Dobrý den" }, "sandbox")).toEqual({ ok: false, code: "STRUCTURED_ONLY" });
    await db.accessGrant.deleteMany();
  });

  it("after U1 holds '+420 777…' from B for support, flags it, and delivers it to A only once approved", async () => {
    const { f, channel } = w;
    await grantU1(db, w, f.B.org.id);
    const before = await db.notification.count({ where: { user: { memberships: { some: { organizationId: f.A.org.id } } } } });

    const plain = await sendFree(f.B.user.id, f.B.org.id, channel.B, { body: "Dlužník uznal dluh v březnu." }, "sandbox");
    const phone = await sendFree(f.B.user.id, f.B.org.id, channel.B, { body: "Volejte +420 777 123 456" }, "sandbox");
    if (!plain.ok || !phone.ok) throw new Error("send");

    // Pending: only its author sees it; A cannot list or open it; nobody is notified.
    expect(await seenBy("B", channel.B)).toEqual([plain.messageId, phone.messageId]);
    expect(await seenBy("A", channel.B)).toEqual([]);
    expect(await readMessage(f.A.user.id, f.A.org.id, phone.messageId)).toEqual({ ok: false, code: "NOT_FOUND" });
    const mine = await readMessage(f.B.user.id, f.B.org.id, phone.messageId);
    expect(mine).toMatchObject({ ok: true, message: { mine: true, moderation: "PENDING" } });
    expect(await db.notification.count({ where: { user: { memberships: { some: { organizationId: f.A.org.id } } } } })).toBe(before);

    // The detector only orders the queue: the phone message comes first, both are still pending.
    const queue = await moderationQueue(f.S.user.id);
    expect(queue.ok && queue.messages.map((m) => [m.id, m.flagged])).toEqual([
      [phone.messageId, true],
      [plain.messageId, false],
    ]);
    expect(await moderationQueue(f.B.user.id)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await moderateMessage(f.B.user.id, phone.messageId, "APPROVED", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });

    expect(await moderateMessage(f.S.user.id, phone.messageId, "APPROVED", "sandbox")).toEqual({ ok: true });
    expect(await seenBy("A", channel.B)).toEqual([phone.messageId]);
    const seen = await readMessage(f.A.user.id, f.A.org.id, phone.messageId);
    expect(seen.ok && seen.message).not.toHaveProperty("moderation");
    expect(await db.notification.count({ where: { user: { memberships: { some: { organizationId: f.A.org.id } } } } })).toBeGreaterThan(before);

    // A rejected message is never delivered, and the decision is final.
    expect(await moderateMessage(f.S.user.id, plain.messageId, "REJECTED", "sandbox")).toEqual({ ok: true });
    expect(await moderateMessage(f.S.user.id, plain.messageId, "APPROVED", "sandbox")).toEqual({ ok: false, code: "ALREADY_DECIDED" });
    expect(await seenBy("A", channel.B)).toEqual([phone.messageId]);
    expect(await readMessage(f.A.user.id, f.A.org.id, plain.messageId)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await db.auditLog.count({ where: { action: { startsWith: "channel.moderate." } } })).toBe(2);
  });

  it("accepts only SHARED_REDACTED versions of the offer's case as attachments", async () => {
    const { f, channel } = w;
    const original = await sharedDoc(db, w, 2, "OWNER_ONLY");
    expect(await sendFree(f.A.user.id, f.A.org.id, channel.B, { attachmentDocVersionId: original.id }, "sandbox")).toEqual({ ok: false, code: "ATTACHMENT_NOT_SHAREABLE" });
    const redacted = await sharedDoc(db, w, 3);
    expect(await sendFree(f.A.user.id, f.A.org.id, channel.B, { attachmentDocVersionId: redacted.id }, "sandbox")).toMatchObject({ ok: true });
  });

  it("notifies with 'Nová zpráva v Debtorii' and a link only: no amount, name or message text in the e-mail", async () => {
    const { f, channel } = w;
    await sendStructured(f.A.user.id, f.A.org.id, channel.B, { type: "PROPOSE_TERMS", values: { price: 187654, currency: "CZK" } }, "sandbox");
    const mails = await db.notification.findMany({ where: { channel: "email", template: "channel.message" } });
    expect(mails.length).toBeGreaterThan(0);
    const sentinels = ["187654", "Volejte", "Dlužník", f.D.name, f.A.org.legalName, f.B.org.legalName, f.A.user.email, "400000", "CZ-A12-F1"];
    for (const m of mails) {
      expect(Object.keys(m.payload as object)).toEqual(["link"]);
      const text = JSON.stringify(m);
      for (const s of sentinels) expect(text, s).not.toContain(s);
    }
    const { default: cs } = await import("@/lib/i18n/dictionaries/cs.json");
    expect((cs.notify.templates as Record<string, string>)["channel.message"]).toBe("Nová zpráva v Debtorii: {link}");
  });
});

// Poppler's own readers on a buffer: what a recipient's tools would extract from the file.
function poppler(tool: "pdftotext" | "pdfinfo", pdf: Buffer, ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "t09-"));
  try {
    writeFileSync(join(dir, "in.pdf"), pdf);
    return execFileSync(tool, [...args, join(dir, "in.pdf"), ...(tool === "pdftotext" ? ["-"] : [])], { encoding: "utf8" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// A valid PDF of `pages` empty pages of w × h points.
function blankPdf(pages: number, w: number, h: number): Buffer {
  const objs = ["<< /Type /Catalog /Pages 2 0 R >>", `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${i + 3} 0 R`).join(" ")}] /Count ${pages} >>`];
  for (let i = 0; i < pages; i++) objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] >>`);
  let out = "%PDF-1.4\n";
  const offsets = objs.map((o, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
    return at;
  });
  const xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  return Buffer.from(`${out}${xref}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${out.length}\n%%EOF\n`, "latin1");
}

const LEAKY = readFileSync(join(__dirname, "../fixtures/leaky.pdf"));
const LEAKS = ["KONTAKT-LEAK", "POD-BOXEM-LEAK", "BILY-TEXT-LEAK", "OCR-VRSTVA-LEAK", "INFO-AUTOR-LEAK", "INFO-PRODUCER-LEAK", "XMP-AUTOR-LEAK"];

describe("T09 redaction and closed communication (files)", () => {
  it("the fixture leaks: text layer, hidden and OCR text, Info and XMP metadata", () => {
    const text = poppler("pdftotext", LEAKY);
    for (const s of ["KONTAKT-LEAK", "POD-BOXEM-LEAK", "BILY-TEXT-LEAK", "OCR-VRSTVA-LEAK"]) expect(text).toContain(s);
    expect(poppler("pdfinfo", LEAKY)).toContain("INFO-AUTOR-LEAK");
    expect(poppler("pdfinfo", LEAKY, "-meta")).toContain("XMP-AUTOR-LEAK");
  });

  it("flattening leaves page images only: no text layer, no Info or XMP metadata", async () => {
    const { flattenPdf } = await import("@/lib/providers/flattener");
    const out = await flattenPdf(LEAKY);
    expect(poppler("pdftotext", out).trim()).toBe("");
    const info = poppler("pdfinfo", out);
    expect(info).toMatch(/Pages:\s+1\n/);
    expect(info).toMatch(/Metadata Stream: no/);
    expect(info).not.toMatch(/^(Title|Author|Creator|Producer|CreationDate|ModDate):/m);
    expect(poppler("pdfinfo", out, "-meta").trim()).toBe("");
    const raw = out.toString("latin1");
    for (const s of [...LEAKS, "/Info", "/Metadata", "xmpmeta", "/Font"]) expect(raw, s).not.toContain(s);
  });

  it("refuses a PDF over the page cap or with an oversized page, before rendering anything", async () => {
    const { flattenPdf, MAX_PAGES } = await import("@/lib/providers/flattener");
    await expect(flattenPdf(blankPdf(MAX_PAGES + 1, 595, 842))).rejects.toThrow(/too many pages/);
    await expect(flattenPdf(blankPdf(1, 14400, 14400))).rejects.toThrow(/page too large/);
    const ok = await flattenPdf(blankPdf(MAX_PAGES, 595, 842));
    expect(poppler("pdfinfo", ok)).toMatch(new RegExp(`Pages:\\s+${MAX_PAGES}\\n`));
  });

  it("refuses a file that is not a PDF", async () => {
    const { flattenPdf } = await import("@/lib/providers/flattener");
    await expect(flattenPdf(Buffer.from("not a pdf"))).rejects.toThrow();
  });

  const pdf = (bytes: Buffer) => ({ type: "application/pdf", bytes });
  const grantWith = (docVersionIds: string[]) =>
    grantAssessment(w.f.A.user.id, w.f.A.org.id, w.channel.C, { purpose: "posouzení", docVersionIds, debtorFields: [], validUntil: new Date(Date.now() + 86_400_000) }, "sandbox");
  let original: string;

  beforeAll(async () => {
    await db.config.create({ data: { key: "d3", environment: "sandbox", status: "TEST", value: { u1MaxDays: 14, revealPartiesAt: "U2_CONFIRMATION", handoverPackage: "LISTED_DOCS_ONLY" } } });
    const up = await uploadDocumentVersion(w.f.A.user.id, w.caseId, { docType: "invoice", file: { name: "faktura-Dluznik.pdf", ...pdf(LEAKY) } }, "sandbox");
    if (!up.ok) throw new Error(up.code);
    original = up.id;
  });

  it("the owner's redacted upload is flattened, stored as SHARED_REDACTED awaiting review, and goes out as dokument-<id>.pdf", async () => {
    const r = await uploadRedactedVersion(w.f.A.user.id, w.caseId, { sourceVersionId: original, file: pdf(LEAKY) }, "sandbox");
    if (!r.ok) throw new Error(r.code);
    const v = await db.documentVersion.findUniqueOrThrow({ where: { id: r.id } });
    expect(v).toMatchObject({ visibility: "SHARED_REDACTED", origin: "REDACTED_FLATTENED", reviewedAt: null, reviewedById: null, docType: "invoice-redacted", inputsSnapshot: { sourceVersionId: original } });
    expect(await db.auditLog.count({ where: { action: "document.redacted", entityId: r.id } })).toBe(1);

    const file = await downloadDocumentVersion(w.f.A.user.id, r.id, "sandbox");
    if (!file.ok) throw new Error(file.code);
    expect(file.fileName).toBe(`dokument-${r.id}.pdf`);
    expect(file.contentType).toBe("application/pdf");
    expect(poppler("pdftotext", file.content).trim()).toBe("");
    expect(poppler("pdfinfo", file.content, "-meta").trim()).toBe("");
    const raw = file.content.toString("latin1");
    for (const s of [...LEAKS, "faktura-Dluznik", "/Info", "/Metadata"]) expect(raw, s).not.toContain(s);
  });

  it("before support approval it cannot be added to a grant or attached; the original's version ID is rejected", async () => {
    const r = await uploadRedactedVersion(w.f.A.user.id, w.caseId, { sourceVersionId: original, file: pdf(LEAKY) }, "sandbox");
    if (!r.ok) throw new Error(r.code);
    expect(await grantWith([r.id])).toEqual({ ok: false, code: "DOCUMENT_NOT_SHAREABLE" });
    expect(await grantWith([original])).toEqual({ ok: false, code: "DOCUMENT_NOT_SHAREABLE" });
    expect(await sendFree(w.f.A.user.id, w.f.A.org.id, w.channel.B, { attachmentDocVersionId: r.id }, "sandbox")).toEqual({ ok: false, code: "ATTACHMENT_NOT_SHAREABLE" });

    const queue = await redactionQueue(w.f.S.user.id);
    expect(queue.ok && queue.versions.map((x) => x.id)).toContain(r.id);
    expect(await reviewRedaction(w.f.S.user.id, r.id, "APPROVED", "sandbox")).toEqual({ ok: true });
    expect(await db.documentVersion.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ reviewedById: w.f.S.user.id, reviewedAt: expect.any(Date) });
    expect(await grantWith([r.id])).toMatchObject({ ok: true });
    expect(await grantWith([original, r.id])).toEqual({ ok: false, code: "DOCUMENT_NOT_SHAREABLE" });
  });

  it("only support decides, once; a rejected version is never shareable", async () => {
    const r = await uploadRedactedVersion(w.f.A.user.id, w.caseId, { sourceVersionId: original, file: pdf(LEAKY) }, "sandbox");
    if (!r.ok) throw new Error(r.code);
    expect(await redactionQueue(w.f.A.user.id)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await reviewRedaction(w.f.A.user.id, r.id, "APPROVED", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await redactionFile(w.f.A.user.id, r.id, "sandbox")).toBeNull();
    expect(await redactionFile(w.f.S.user.id, original, "sandbox")).toBeNull();
    expect(await redactionFile(w.f.S.user.id, r.id, "sandbox")).toMatchObject({ documentVersionId: r.id });
    expect(await db.auditLog.count({ where: { action: "document.redaction.open", entityId: r.id, actorId: w.f.S.user.id } })).toBe(1);
    expect(await reviewRedaction(w.f.S.user.id, r.id, "REJECTED", "sandbox")).toEqual({ ok: true });
    expect(await reviewRedaction(w.f.S.user.id, r.id, "APPROVED", "sandbox")).toEqual({ ok: false, code: "ALREADY_DECIDED" });
    expect(await grantWith([r.id])).toEqual({ ok: false, code: "DOCUMENT_NOT_SHAREABLE" });
    const queue = await redactionQueue(w.f.S.user.id);
    expect(queue.ok && queue.versions.map((x) => x.id)).not.toContain(r.id);
    expect(await redactionFile(w.f.S.user.id, r.id, "sandbox")).toBeNull(); // decided: no longer served
    expect(await db.auditLog.count({ where: { action: "document.redaction.REJECTED", entityId: r.id } })).toBe(1);
  });

  it("refuses org Z, a source that is not an original of the case, and a file that is not a PDF; stores nothing", async () => {
    const before = [await db.documentVersion.count(), bucket.size];
    const z = await uploadRedactedVersion(w.f.Z.user.id, w.caseId, { sourceVersionId: original, file: pdf(LEAKY) }, "sandbox");
    expect(z.ok).toBe(false);
    expect(JSON.stringify(z)).not.toContain("CZ-A12-F1");
    const shared = await sharedDoc(db, w, 9);
    expect(await uploadRedactedVersion(w.f.A.user.id, w.caseId, { sourceVersionId: shared.id, file: pdf(LEAKY) }, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await uploadRedactedVersion(w.f.A.user.id, w.caseId, { sourceVersionId: original, file: { type: "image/png", bytes: LEAKY } }, "sandbox")).toEqual({ ok: false, code: "BAD_FILE" });
    expect(await uploadRedactedVersion(w.f.A.user.id, w.caseId, { sourceVersionId: original, file: pdf(Buffer.from("%PDF-1.4 broken")) }, "sandbox")).toEqual({ ok: false, code: "BAD_FILE" });
    expect([await db.documentVersion.count(), bucket.size]).toEqual([before[0] + 1, before[1]]); // + the sharedDoc row only
  });
});
