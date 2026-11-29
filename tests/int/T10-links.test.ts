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

const { uploadDocumentVersion } = await import("@/lib/services/documents");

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
