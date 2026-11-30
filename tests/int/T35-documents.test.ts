import { beforeAll, describe, expect, it, vi } from "vitest";
import jsQR from "jsqr";
import { db } from "@/lib/db";
import { F1, syntheticInvoicePdf } from "@/prisma/f1";
import { seedPriceList } from "@/prisma/price-list";
import { seedDocumentTemplates } from "@/prisma/document-templates";
import type { DocumentInputs } from "@/lib/templates/claim-statement";
import { createFixtures, type Fixtures } from "./fixtures";

// MinIO is the outside boundary: an in-memory bucket stands in for it. env is mutable so one test can
// run as production.
const bucket = vi.hoisted(() => new Map<string, { content: Buffer; contentType: string }>());
vi.mock("@/lib/providers/storage", () => ({
  storage: { put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }) },
}));
vi.mock("@/lib/env", () => ({ env: { APP_ENV: "sandbox", APP_URL: "https://debtoria.test" } }));

// Decodes the QR the way a phone would (as in T32): qrcode's `M x y.5 h n` runs → pixels → jsQR.
function decodeQrSvg(svg: string): string | undefined {
  const size = Number(/viewBox="0 0 (\d+) \1"/.exec(svg)![1]);
  const dark = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const d = /<path stroke="#000000" d="([^"]+)"/.exec(svg)![1];
  let x = 0;
  let y = 0;
  for (const [, op, a, b] of d.matchAll(/([Mmh])(\d+(?:\.\d+)?)(?:\s(\d+(?:\.\d+)?))?/g)) {
    if (op === "M") [x, y] = [Number(a), Math.floor(Number(b))];
    else if (op === "m") [x, y] = [x + Number(a), y + Math.floor(Number(b))];
    else for (let i = 0; i < Number(a); i++) dark[y][x++] = true;
  }
  const scale = 4;
  const px = size * scale;
  const rgba = new Uint8ClampedArray(px * px * 4);
  for (let i = 0; i < px * px; i++) {
    const v = dark[Math.floor(i / px / scale)][Math.floor((i % px) / scale)] ? 0 : 255;
    rgba.set([v, v, v, 255], i * 4);
  }
  return jsQR(rgba, px, px)?.data;
}

const { createClaimCase, addClaimItem, confirmClaimItem, activateCase } = await import("@/lib/services/claims");
const { generateCaseDocument, uploadDocumentVersion } = await import("@/lib/services/documents");
const { resolveDocumentLink } = await import("@/lib/services/document-links");

async function stored(versionId: string) {
  const v = await db.documentVersion.findUniqueOrThrow({ where: { id: versionId } });
  const file = bucket.get(v.objectKey)!;
  return { v, file, html: file.content.toString("utf8") };
}

let f: Fixtures;

// F1 (four invoices of 100 000 Kč), confirmed and activated by A; debtor as given.
async function f1Case(debtor: Record<string, unknown> = F1.debtor): Promise<string> {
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

const ASOF = "2026-11-30";

beforeAll(async () => {
  f = await createFixtures(db);
  await db.config.create({ data: { key: "modules", environment: "sandbox", status: "TEST", value: { manage: true, collect: true, sell: true } } });
  await seedPriceList(db);
  await seedDocumentTemplates(db);
  await db.subscription.create({
    data: { orgId: f.A.org.id, planCode: "SCALE", period: "MONTH", status: "TRIALING", trialEndsAt: new Date(Date.now() + 864e5), currentPeriodEnd: new Date(Date.now() + 864e5) },
  });
});

describe("T35 generation refuses missing case data (B06)", () => {
  it("debtor address missing → MISSING_FIELDS [debtor.address], no document, no file, no link", async () => {
    const caseId = await f1Case({ ...F1.debtor, address: undefined });
    const files = bucket.size;
    for (const type of ["CLAIM_STATEMENT", "REMINDER"] as const) {
      expect(await generateCaseDocument(f.A.user.id, caseId, type, "sandbox", ASOF)).toEqual({ ok: false, code: "MISSING_FIELDS", fields: ["debtor.address"] });
    }
    expect(await db.documentVersion.count({ where: { caseId } })).toBe(0);
    expect(await db.documentLink.count()).toBe(0);
    expect(bucket.size).toBe(files);
    expect(await db.auditLog.count({ where: { action: "document.generated" } })).toBe(0);
  });
});

describe("T35 registry templates: label, QR, snapshot (B06)", () => {
  it("the PLACEHOLDER reminder renders ZKUŠEBNÍ VZOR, the template id and version, and a QR that opens the card", async () => {
    const caseId = await f1Case();
    const r = await generateCaseDocument(f.A.user.id, caseId, "REMINDER", "sandbox", ASOF);
    if (!r.ok) throw new Error(r.code);
    const { v, file, html } = await stored(r.id);
    const template = await db.documentTemplate.findFirstOrThrow({ where: { type: "REMINDER" } });
    expect(template).toMatchObject({ status: "PLACEHOLDER", kind: "NOTICE" });
    expect(html).toContain("ZKUŠEBNÍ VZOR");
    expect(html).not.toContain("PRACOVNÍ NÁVRH"); // a NOTICE is not a working draft
    expect(html).toContain(`Šablona ${template.id}, verze 1, zkušební vzor`);
    expect(html).toContain(r.id);
    for (const inv of F1.invoices) expect(html).toContain(`${inv.sourceId}-${caseId}`);
    expect(v).toMatchObject({ caseId, docType: "reminder", version: 1, origin: "GENERATED", visibility: "OWNER_ONLY", templateId: template.id, authorUserId: f.A.user.id });
    expect(v.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(v.sha256).toBe((await import("@/lib/ids")).sha256hex(file.content));

    const url = decodeQrSvg(/<svg[\s\S]*?<\/svg>/.exec(html)![0])!;
    expect(url).toMatch(/^https:\/\/debtoria\.test\/q\/[A-Za-z0-9_-]{43}$/);
    expect(await resolveDocumentLink(f.A.user.id, url.split("/q/")[1])).toEqual({ kind: "card", caseId });
    expect(await db.auditLog.count({ where: { action: "document.generated", entityId: r.id, actingForOrgId: f.A.org.id } })).toBe(1);
  });

  it("inputsSnapshot holds what was rendered: the debtor, the four items and the balance as of the date", async () => {
    const caseId = await f1Case();
    const r = await generateCaseDocument(f.A.user.id, caseId, "CLAIM_STATEMENT", "sandbox", ASOF);
    if (!r.ok) throw new Error(r.code);
    const snap = (await stored(r.id)).v.inputsSnapshot as unknown as DocumentInputs;
    expect(snap).toMatchObject({ asOf: ASOF, debtor: { name: F1.debtor.name, address: F1.debtor.address }, creditor: { name: f.A.org.legalName } });
    expect(snap.interest.items).toHaveLength(4);
    expect(snap.balance).toMatchObject({ principal: 40_000_000, total: 40_000_000 });
  });

  it("generating again makes version 2 and supersedes version 1 (its QR then says superseded)", async () => {
    const caseId = await f1Case();
    const first = await generateCaseDocument(f.A.user.id, caseId, "CLAIM_STATEMENT", "sandbox", ASOF);
    const second = await generateCaseDocument(f.A.user.id, caseId, "CLAIM_STATEMENT", "sandbox", ASOF);
    if (!first.ok || !second.ok) throw new Error("generation failed");
    expect(second.version).toBe(2);
    expect((await db.documentVersion.findUniqueOrThrow({ where: { id: first.id } })).supersededAt).not.toBeNull();
    expect((await db.documentVersion.findUniqueOrThrow({ where: { id: second.id } })).supersededAt).toBeNull();
    const url = decodeQrSvg(/<svg[\s\S]*?<\/svg>/.exec((await stored(first.id)).html)![0])!;
    expect(await resolveDocumentLink(f.A.user.id, url.split("/q/")[1])).toEqual({ kind: "superseded" });
  });

  it("an assigned worker may generate; another firm → NOT_FOUND; an unassigned worker → FORBIDDEN; nothing written", async () => {
    const caseId = await f1Case();
    expect(await generateCaseDocument(f.B.user.id, caseId, "REMINDER", "sandbox", ASOF)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await generateCaseDocument(f.A_w.user.id, caseId, "REMINDER", "sandbox", ASOF)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await db.documentVersion.count({ where: { caseId } })).toBe(0);
    await db.caseAssignment.create({ data: { caseId, userId: f.A_w.user.id } });
    expect(await generateCaseDocument(f.A_w.user.id, caseId, "REMINDER", "sandbox", ASOF)).toMatchObject({ ok: true });
  });
});

describe("T35 production refuses unapproved notices (B06)", () => {
  it("PLACEHOLDER NOTICE → TEMPLATE_NOT_APPROVED, nothing written; the PLACEHOLDER STATEMENT still generates", async () => {
    const caseId = await f1Case();
    expect(await generateCaseDocument(f.A.user.id, caseId, "REMINDER", "production", ASOF)).toEqual({ ok: false, code: "TEMPLATE_NOT_APPROVED" });
    expect(await db.documentVersion.count({ where: { caseId } })).toBe(0);
    expect(await generateCaseDocument(f.A.user.id, caseId, "CLAIM_STATEMENT", "production", ASOF)).toMatchObject({ ok: true });
  });

  it("once the attorney approves the NOTICE, production generates it without ZKUŠEBNÍ VZOR", async () => {
    const caseId = await f1Case();
    await db.documentTemplate.updateMany({ where: { type: "REMINDER" }, data: { status: "ATTORNEY_APPROVED" } });
    const r = await generateCaseDocument(f.A.user.id, caseId, "REMINDER", "production", ASOF);
    await db.documentTemplate.updateMany({ where: { type: "REMINDER" }, data: { status: "PLACEHOLDER" } });
    if (!r.ok) throw new Error(r.code);
    const { html } = await stored(r.id);
    expect(html).not.toContain("ZKUŠEBNÍ VZOR");
    expect(html).toContain("schváleno advokátem");
  });

  it("a case in a country without a template → TEMPLATE_NOT_FOUND", async () => {
    const caseId = await f1Case({ ...F1.debtor, countryCode: "SK" });
    expect(await generateCaseDocument(f.A.user.id, caseId, "REMINDER", "sandbox", ASOF)).toEqual({ ok: false, code: "TEMPLATE_NOT_FOUND" });
  });
});

// Invented repo rates (as in T26): F1 statutory to 30. 11. 2026 = 14 057,53 Kč late interest (worked by hand in T26).
const H1 = { validFrom: new Date("2026-01-01"), ratePct: "3.50", sourceUrl: "https://example.test/TEST-repo-H1-2026" };
const H2 = { validFrom: new Date("2026-07-01"), ratePct: "4.00", sourceUrl: "https://example.test/TEST-repo-H2-2026" };
const nbsp = (s: string) => s.replace(/\s/g, " ");
const field = (html: string, name: string) => nbsp(new RegExp(`data-field="${name}">([^<]+)<`).exec(html)![1]);

// F1 with statutory interest; the stand-ins set the stages the send steps (B09 reminder, B15 attorney-issued pre-suit) will set.
async function statutoryF1(): Promise<string> {
  const caseId = await f1Case();
  await db.case.update({ where: { id: caseId }, data: { interestMode: "STATUTORY" } });
  return caseId;
}
const sentStandIn = (caseId: string, manageStage: "REMINDED" | "PRESUIT_SENT") => db.case.update({ where: { id: caseId }, data: { manageStage } });
// Row count of a table, 0 while the table does not exist yet.
async function rowsIn(table: string): Promise<number> {
  const [{ exists }] = await db.$queryRaw<{ exists: boolean }[]>`SELECT to_regclass(${`"${table}"`}) IS NOT NULL AS exists`;
  if (!exists) return 0;
  const [{ n }] = await db.$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM "${table}"`);
  return n;
}
const stage = async (caseId: string) => (await db.case.findUniqueOrThrow({ where: { id: caseId }, select: { manageStage: true } })).manageStage;

describe("T35 working drafts up to the lawsuit (B08)", () => {
  beforeAll(async () => {
    await db.repoRate.deleteMany();
    await db.repoRate.createMany({ data: [H1, H2].map((r) => ({ ...r, enteredById: f.S.user.id })) });
  });

  it("the § 142a pre-suit draft: REMINDED → PRESUIT_DRAFTED, four invoices, the B05 calculation, working-draft label and template version", async () => {
    const caseId = await statutoryF1();
    await sentStandIn(caseId, "REMINDED");
    const r = await generateCaseDocument(f.A.user.id, caseId, "PRESUIT_DRAFT", "sandbox", ASOF);
    if (!r.ok) throw new Error(r.code);
    expect(await stage(caseId)).toBe("PRESUIT_DRAFTED");
    const { v, html } = await stored(r.id);
    const template = await db.documentTemplate.findFirstOrThrow({ where: { type: "PRESUIT_DRAFT" } });
    expect(template).toMatchObject({ status: "PLACEHOLDER", kind: "WORKING_DRAFT" });
    expect(v).toMatchObject({ docType: "presuit-draft", origin: "GENERATED", visibility: "OWNER_ONLY" });
    expect(html).toContain("PRACOVNÍ NÁVRH – není právním výstupem advokáta. Neodesílat, nepodávat.");
    expect(html).toContain(`Šablona ${template.id}, verze 1, zkušební vzor`);
    expect(html).toContain("§ 142a");
    for (const inv of F1.invoices) expect(html).toContain(`${inv.sourceId}-${caseId}`);
    expect(field(html, "lateInterest")).toBe("14 057,53 Kč");
    expect(field(html, "total")).toBe("414 057,53 Kč");
  });

  it("the lawsuit draft: refused before the pre-suit is sent; then PRESUIT_SENT → LAWSUIT_DRAFTED with parties, items, petitum interest lines and oral-order wording", async () => {
    const caseId = await statutoryF1();
    await sentStandIn(caseId, "REMINDED");
    expect(await generateCaseDocument(f.A.user.id, caseId, "LAWSUIT_DRAFT", "sandbox", ASOF)).toEqual({ ok: false, code: "WRONG_STAGE", stage: "REMINDED" });
    expect(await generateCaseDocument(f.A.user.id, caseId, "PRESUIT_DRAFT", "sandbox", ASOF)).toMatchObject({ ok: true });
    expect(await generateCaseDocument(f.A.user.id, caseId, "LAWSUIT_DRAFT", "sandbox", ASOF)).toEqual({ ok: false, code: "WRONG_STAGE", stage: "PRESUIT_DRAFTED" });
    expect(await db.documentVersion.count({ where: { caseId, docType: "lawsuit-draft" } })).toBe(0);

    await sentStandIn(caseId, "PRESUIT_SENT");
    const r = await generateCaseDocument(f.A.user.id, caseId, "LAWSUIT_DRAFT", "sandbox", ASOF);
    if (!r.ok) throw new Error(r.code);
    expect(await stage(caseId)).toBe("LAWSUIT_DRAFTED");
    const { v, html } = await stored(r.id);
    const template = await db.documentTemplate.findFirstOrThrow({ where: { type: "LAWSUIT_DRAFT" } });
    expect(template).toMatchObject({ status: "PLACEHOLDER", kind: "WORKING_DRAFT" });
    expect(v).toMatchObject({ docType: "lawsuit-draft", origin: "GENERATED" });
    expect(html).toContain("PRACOVNÍ NÁVRH – není právním výstupem advokáta. Neodesílat, nepodávat.");
    expect(html).toContain(`Šablona ${template.id}, verze 1, zkušební vzor`);
    expect(html).toContain(`Žalobce: <strong>${f.A.org.legalName}</strong>`);
    expect(html).toContain(`Žalovaný: <strong>${F1.debtor.name}</strong>`);
    for (const inv of F1.invoices) expect(html).toContain(`${inv.sourceId}-${caseId}`);
    expect(html).toContain("ústní objednávky");
    expect(html).not.toMatch(/smluvní pokut/i);
    expect(html).not.toMatch(/<form|<button/); // no send or file control in the draft itself
    const text = nbsp(html);
    expect(text).toContain("úrok z prodlení ve výši 11,50 % ročně z částky 100 000,00 Kč od 30. 6. 2026 do zaplacení");
    expect(text).toContain("úrok z prodlení ve výši 12,00 % ročně z částky 100 000,00 Kč od 29. 9. 2026 do zaplacení");
    expect(field(html, "principal")).toBe("400 000,00 Kč");
    expect(field(html, "lateInterest")).toBe("14 057,53 Kč");
    expect(field(html, "total")).toBe("414 057,53 Kč");
  });

  it("a disputed case gets no working draft step", async () => {
    const caseId = await statutoryF1();
    await db.case.update({ where: { id: caseId }, data: { manageStage: "REMINDED", disputeState: "DISPUTED" } });
    expect(await generateCaseDocument(f.A.user.id, caseId, "PRESUIT_DRAFT", "sandbox", ASOF)).toEqual({ ok: false, code: "DISPUTED" });
    expect(await stage(caseId)).toBe("REMINDED");
  });

  it("a case with an uploaded contract: the facts cite the contract, not an oral order", async () => {
    const caseId = await statutoryF1();
    const up = await uploadDocumentVersion(f.A.user.id, caseId, { docType: "contract", file: { name: "smlouva.pdf", type: "application/pdf", bytes: syntheticInvoicePdf("SMLOUVA") } }, "sandbox");
    if (!up.ok) throw new Error(up.code);
    await sentStandIn(caseId, "PRESUIT_SENT");
    const r = await generateCaseDocument(f.A.user.id, caseId, "LAWSUIT_DRAFT", "sandbox", ASOF);
    if (!r.ok) throw new Error(r.code);
    const { html } = await stored(r.id);
    expect(html).toContain("na základě smlouvy");
    expect(html).not.toContain("ústní objednávky");
  });

  it("T35 walkthrough: F1 → reminder → pre-suit draft → lawsuit draft → evidence list listing all of them; nothing sent, ordered or filed", async () => {
    const caseId = await statutoryF1();
    const invoice = await uploadDocumentVersion(f.A.user.id, caseId, { docType: "invoice", file: { name: "f.pdf", type: "application/pdf", bytes: syntheticInvoicePdf("F1-2026-0601") } }, "sandbox");
    if (!invoice.ok) throw new Error(invoice.code);

    const outputs: string[] = [];
    const generate = async (type: "REMINDER" | "PRESUIT_DRAFT" | "LAWSUIT_DRAFT" | "EVIDENCE_LIST") => {
      const r = await generateCaseDocument(f.A.user.id, caseId, type, "sandbox", ASOF);
      if (!r.ok) throw new Error(r.code);
      return r.id;
    };
    outputs.push(await generate("REMINDER"));
    await sentStandIn(caseId, "REMINDED");
    outputs.push(await generate("PRESUIT_DRAFT"));
    await sentStandIn(caseId, "PRESUIT_SENT");
    outputs.push(await generate("LAWSUIT_DRAFT"));
    expect(await stage(caseId)).toBe("LAWSUIT_DRAFTED");
    const list = await generate("EVIDENCE_LIST");
    expect(await stage(caseId)).toBe("LAWSUIT_DRAFTED"); // the evidence list moves nothing

    const template = await db.documentTemplate.findFirstOrThrow({ where: { type: "EVIDENCE_LIST" } });
    expect(template).toMatchObject({ status: "PLACEHOLDER", kind: "WORKING_DRAFT" });
    const { html } = await stored(list);
    expect(html).toContain("PRACOVNÍ NÁVRH – není právním výstupem advokáta. Neodesílat, nepodávat.");
    expect(html).toContain(`Šablona ${template.id}, verze 1, zkušební vzor`);
    for (const id of [invoice.id, ...outputs]) expect(html).toContain(id);
    expect(html).toContain("Záznamy o odeslání: žádné");
    for (const id of [...outputs, list]) {
      const out = (await stored(id)).html;
      for (const inv of F1.invoices) expect(out).toContain(`${inv.sourceId}-${caseId}`);
      expect(field(out, "total")).toBe("414 057,53 Kč");
    }
    for (const id of outputs.slice(1)) {
      const t = await db.documentTemplate.findUniqueOrThrow({ where: { id: (await stored(id)).v.templateId! } });
      expect((await stored(id)).html).toContain(`Šablona ${t.id}, verze ${t.version}`);
      expect((await stored(id)).html).toContain("PRACOVNÍ NÁVRH");
    }

    // Generation sends, orders and files nothing (Dispatch arrives with B09, LegalOrder with B14).
    for (const table of ["Dispatch", "LegalOrder", "Order"]) expect(await rowsIn(table)).toBe(0);
  });

  it("debtor address removed → the lawsuit draft is refused with the missing field; nothing written", async () => {
    const caseId = await f1Case({ ...F1.debtor, address: undefined });
    await sentStandIn(caseId, "PRESUIT_SENT");
    expect(await generateCaseDocument(f.A.user.id, caseId, "LAWSUIT_DRAFT", "sandbox", ASOF)).toEqual({ ok: false, code: "MISSING_FIELDS", fields: ["debtor.address"] });
    expect(await db.documentVersion.count({ where: { caseId } })).toBe(0);
    expect(await stage(caseId)).toBe("PRESUIT_SENT");
  });
});
