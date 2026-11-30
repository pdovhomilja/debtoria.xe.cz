import { beforeAll, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "@/lib/db";
import { F1 } from "@/prisma/f1";
import { seedPriceList } from "@/prisma/price-list";
import { seedDocumentTemplates } from "@/prisma/document-templates";
import { createFixtures, type Fixtures } from "./fixtures";

// B07: the claim statement through a real Gotenberg (CI starts it; skipped when GOTENBERG_URL is unset).
// MinIO stays an in-memory bucket.
const GOTENBERG_URL = vi.hoisted(() => process.env.GOTENBERG_URL);
const bucket = vi.hoisted(() => new Map<string, { content: Buffer; contentType: string }>());
vi.mock("@/lib/providers/storage", () => ({
  storage: { put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }) },
}));
vi.mock("@/lib/env", () => ({
  env: { APP_ENV: "sandbox", APP_URL: "https://debtoria.test", PROVIDER_RENDERER: "gotenberg", GOTENBERG_URL },
}));

const { createClaimCase, addClaimItem, confirmClaimItem, activateCase } = await import("@/lib/services/claims");
const { generateCaseDocument } = await import("@/lib/services/documents");

const ASOF = "2026-11-30";
let f: Fixtures;

async function f1Case(): Promise<string> {
  const created = await createClaimCase(f.A.user.id, f.A.org.id, { debtor: F1.debtor, debtorKind: "BUSINESS" }, "sandbox");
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

// The stored version, its file, and the text a reader extracts from the PDF (poppler's pdftotext).
async function storedPdf(versionId: string) {
  const v = await db.documentVersion.findUniqueOrThrow({ where: { id: versionId } });
  const file = bucket.get(v.objectKey)!;
  const path = join(mkdtempSync(join(tmpdir(), "b07-")), "doc.pdf");
  writeFileSync(path, file.content);
  const text = execFileSync("pdftotext", ["-enc", "UTF-8", path, "-"]).toString("utf8").replace(/\s+/g, " ");
  return { v, file, text };
}

describe.skipIf(!GOTENBERG_URL)("PDF renderer through Gotenberg (B07)", () => {
  beforeAll(async () => {
    f = await createFixtures(db);
    await db.config.create({ data: { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } } });
    await seedPriceList(db);
    await seedDocumentTemplates(db);
    await db.subscription.create({
      data: { orgId: f.A.org.id, planCode: "SCALE", period: "MONTH", status: "TRIALING", trialEndsAt: new Date(Date.now() + 864e5), currentPeriodEnd: new Date(Date.now() + 864e5) },
    });
  });

  it("claim statement → stored PDF with the reference; sha256 of the version matches its bytes; no working-draft label on a statement", async () => {
    const caseId = await f1Case();
    const { reference } = await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { reference: true } });

    const out = await generateCaseDocument(f.A.user.id, caseId, "CLAIM_STATEMENT", "sandbox", ASOF);
    if (!out.ok) throw new Error(out.code);
    const { v, file, text } = await storedPdf(out.id);

    expect(file.contentType).toBe("application/pdf");
    expect(v.objectKey).toMatch(/\.pdf$/);
    expect(file.content.subarray(0, 5).toString()).toBe("%PDF-");
    expect(v.sha256).toBe(createHash("sha256").update(file.content).digest("hex"));
    expect(text).toContain(reference);
    expect(text).toContain("ZKUŠEBNÍ VZOR");
    expect(text).not.toContain("PRACOVNÍ NÁVRH");
  });

  it("a WORKING_DRAFT template → the PDF carries PRACOVNÍ NÁVRH and the reference", async () => {
    // No working-draft template exists until B08; the label follows the registry row's kind.
    await db.documentTemplate.updateMany({ where: { type: "CLAIM_STATEMENT" }, data: { kind: "WORKING_DRAFT" } });
    const caseId = await f1Case();
    const { reference } = await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { reference: true } });

    const out = await generateCaseDocument(f.A.user.id, caseId, "CLAIM_STATEMENT", "sandbox", ASOF);
    if (!out.ok) throw new Error(out.code);
    const { v, file, text } = await storedPdf(out.id);

    expect(v.sha256).toBe(createHash("sha256").update(file.content).digest("hex"));
    expect(text).toContain(reference);
    // The banner is upper-cased by the layout's CSS, so the PDF text is too.
    expect(text).toContain("PRACOVNÍ NÁVRH – není právním výstupem advokáta. Neodesílat, nepodávat.".toUpperCase());
  });
});
