import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { createFixtures, type Fixtures } from "./fixtures";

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

// The route reads the session cookie through next/headers; the session row itself is real.
let sessionCookie: string | undefined;
vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", () => ({ env: { APP_ENV: "sandbox" } }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { uploadDocumentVersion } = await import("@/lib/services/documents");
const { GET: getDoc } = await import("@/app/api/doc/[id]/route");
const { openSupportAccess } = await import("@/lib/services/support-access");

async function signIn(userId: string | null) {
  sessionCookie = userId ? (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 60_000) } })).id : undefined;
}
const download = (id: string) => getDoc(new Request(`http://localhost/api/doc/${id}`), { params: Promise.resolve({ id }) });

const PDF = Buffer.from("%PDF-1.4 faktura T10");

let f: Fixtures;
let caseId: string;

beforeAll(async () => {
  f = await createFixtures(db);
  caseId = (
    await db.case.create({
      data: { reference: "CZ-T10-1", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "1000", currency: "CZK" },
      select: { id: true },
    })
  ).id;
});

describe("T10 links: document versions", () => {
  it("an upload by A writes an OWNER_ONLY version under a key without the original file name", async () => {
    const res = await uploadDocumentVersion(f.A.user.id, caseId, { docType: "invoice", file: { name: "Faktura Dlužník D.pdf", type: "application/pdf", bytes: PDF } }, "sandbox");
    expect(res.ok).toBe(true);
    const v = await db.documentVersion.findUniqueOrThrow({ where: { id: (res as { id: string }).id } });
    expect(v).toMatchObject({ caseId, docType: "invoice", version: 1, authorUserId: f.A.user.id, authorRole: "OWNER", visibility: "OWNER_ONLY", origin: "UPLOADED" });
    expect(v.objectKey).not.toContain("Faktura");
    expect(bucket.get(v.objectKey)?.content.equals(PDF)).toBe(true);
    expect(await db.auditLog.count({ where: { action: "document.uploaded", entityId: v.id } })).toBe(1);
  });

  it("a second upload of the same type is version 2", async () => {
    const res = await uploadDocumentVersion(f.A.user.id, caseId, { docType: "invoice", file: { name: "x.pdf", type: "application/pdf", bytes: PDF } }, "sandbox");
    const v = await db.documentVersion.findUniqueOrThrow({ where: { id: (res as { id: string }).id } });
    expect(v.version).toBe(2);
  });

  it("refuses Z, an unassigned worker and an unknown file type, and stores nothing", async () => {
    const before = bucket.size;
    const file = { name: "x.pdf", type: "application/pdf", bytes: PDF };
    expect(await uploadDocumentVersion(f.Z.user.id, caseId, { docType: "invoice", file }, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await uploadDocumentVersion(f.A_w.user.id, caseId, { docType: "invoice", file }, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await uploadDocumentVersion(f.A.user.id, caseId, { docType: "invoice", file: { ...file, type: "text/html" } }, "sandbox")).toEqual({ ok: false, code: "BAD_FILE" });
    expect(await uploadDocumentVersion(f.A.user.id, caseId, { docType: "secret", file }, "sandbox")).toEqual({ ok: false, code: "BAD_FILE" });
    expect(bucket.size).toBe(before);
  });
});

describe("T10 links: /api/doc/[id]", () => {
  let versionId: string;

  beforeAll(async () => {
    const res = await uploadDocumentVersion(f.A.user.id, caseId, { docType: "contract", file: { name: "Smlouva s dlužníkem.pdf", type: "application/pdf", bytes: PDF } }, "sandbox");
    versionId = (res as { id: string }).id;
  });

  it("A downloads: 200, the bytes, an opaque file name, no caching, one ExportLog row", async () => {
    await signIn(f.A.user.id);
    const res = await download(versionId);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(PDF)).toBe(true);
    expect(res.headers.get("Content-Disposition")).toBe(`attachment; filename="dokument-${versionId}.pdf"`);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
    expect(res.headers.get("Content-Type")).toBe("application/pdf");
    const logs = await db.exportLog.findMany({ where: { documentVersionId: versionId } });
    expect(logs).toEqual([expect.objectContaining({ userId: f.A.user.id, orgId: f.A.org.id, kind: "DOCUMENT_DOWNLOAD" })]);
  });

  it("checks on every request: Z gets 403, anonymous 401, an unknown id 403; no bytes, no ExportLog", async () => {
    const before = await db.exportLog.count();
    await signIn(f.Z.user.id);
    const z = await download(versionId);
    expect(z.status).toBe(403);
    expect(await z.json()).toEqual({ error: "FORBIDDEN" });
    expect((await download("no-such-version")).status).toBe(403);
    await signIn(null);
    expect((await download(versionId)).status).toBe(401);
    expect(await db.exportLog.count()).toBe(before);
  });
});

describe("T10 links: support break-glass on /api/doc/[id]", () => {
  let versionId: string;

  beforeAll(async () => {
    const res = await uploadDocumentVersion(f.A.user.id, caseId, { docType: "iou", file: { name: "Uznání.pdf", type: "application/pdf", bytes: PDF } }, "sandbox");
    versionId = (res as { id: string }).id;
  });

  it("support without a SupportAccess row gets 403", async () => {
    await signIn(f.S.user.id);
    expect((await download(versionId)).status).toBe(403);
  });

  it("opening break-glass needs a live support account and a reason", async () => {
    expect(await openSupportAccess(f.Z.user.id, caseId, "chci se podívat", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await openSupportAccess(f.S.user.id, caseId, "  ", "sandbox")).toEqual({ ok: false, code: "REASON_REQUIRED" });
    expect(await openSupportAccess(f.S.user.id, "no-such-case", "tiket 42", "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await db.supportAccess.count()).toBe(0);
  });

  it("with a reason: 200, an audit row of the opening and one of the read, both with the reason", async () => {
    const opened = await openSupportAccess(f.S.user.id, caseId, "tiket 42: klient hlásí chybný soubor", "sandbox");
    expect(opened).toMatchObject({ ok: true });
    const row = await db.supportAccess.findFirstOrThrow({ where: { supportUserId: f.S.user.id, caseId } });
    expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(await db.auditLog.count({ where: { action: "support.access.opened", entityId: row.id, reason: "tiket 42: klient hlásí chybný soubor" } })).toBe(1);

    await signIn(f.S.user.id);
    const res = await download(versionId);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(PDF)).toBe(true);
    const reads = await db.auditLog.findMany({ where: { action: "support.document.read", entityId: versionId } });
    expect(reads).toEqual([expect.objectContaining({ actorId: f.S.user.id, reason: "tiket 42: klient hlásí chybný soubor" })]);
    expect(await db.exportLog.count({ where: { documentVersionId: versionId, userId: f.S.user.id } })).toBe(1);
  });

  it("an expired SupportAccess row gives 403 again", async () => {
    await db.supportAccess.updateMany({ where: { supportUserId: f.S.user.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await signIn(f.S.user.id);
    expect((await download(versionId)).status).toBe(403);
  });
});
