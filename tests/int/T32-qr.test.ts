import { beforeAll, describe, expect, it, vi } from "vitest";
import jsQR from "jsqr";
import { db } from "@/lib/db";
import { createFixtures, type Fixtures } from "./fixtures";

// MinIO is the outside boundary: an in-memory bucket stands in for it.
const bucket = vi.hoisted(() => new Map<string, { content: Buffer; contentType: string }>());
vi.mock("@/lib/providers/storage", () => ({
  storage: { put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }) },
}));
vi.mock("@/lib/env", () => ({ env: { APP_ENV: "sandbox", APP_URL: "https://debtoria.test" } }));

const { uploadDocumentVersion } = await import("@/lib/services/documents");
const { documentQrSvg, resolveDocumentLink } = await import("@/lib/services/document-links");
const { renderLayout } = await import("@/lib/templates/layout");
const { agencyWorkspaceAdmits } = await import("@/lib/services/agency-workspace");

// Decodes the QR the way a phone would: the SVG's module rows (qrcode draws them as `M x y.5 h n`
// runs) become pixels, jsQR reads the pixels.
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

// Every row of every table as text: a resolution must create or change nothing.
async function snapshot(): Promise<Record<string, string>> {
  const tables = await db.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  const out: Record<string, string> = {};
  for (const { tablename } of tables) {
    const [row] = await db.$queryRawUnsafe<{ h: string | null }[]>(`SELECT md5(string_agg(t::text, ',' ORDER BY t::text)) AS h FROM "${tablename}" t`);
    out[tablename] = row.h ?? "";
  }
  return out;
}

const PDF = Buffer.from("%PDF-1.4 faktura T32");

let f: Fixtures;
let caseId: string;
let tokens: string[];
let unawardedCaseId: string;
let unawardedToken: string;

beforeAll(async () => {
  f = await createFixtures(db);
  caseId = (
    await db.case.create({
      data: { reference: "CZ-T32-777", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "98765", currency: "CZK" },
      select: { id: true },
    })
  ).id;
  await db.caseAssignment.create({ data: { caseId, userId: f.A_w.user.id } });
  await db.caseRight.create({ data: { caseId, orgId: f.X.org.id, kind: "AGENCY_MANDATE" } });
  const xAgency = await db.agency.findUniqueOrThrow({ where: { organizationId: f.X.org.id } });
  await db.award.create({ data: { caseId, agencyId: xAgency.id, agreedFeePct: "20", scope: "full" } });
  // Y holds a right with no work screen yet (attorney screens come in B14).
  await db.caseRight.create({ data: { caseId, orgId: f.Y.org.id, kind: "ATTORNEY" } });
  // X holds a mandate right on a second case its workspace does not open (no award).
  unawardedCaseId = (
    await db.case.create({
      data: { reference: "CZ-T32-778", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "100", currency: "CZK" },
      select: { id: true },
    })
  ).id;
  await db.caseRight.create({ data: { caseId: unawardedCaseId, orgId: f.X.org.id, kind: "AGENCY_MANDATE" } });
  tokens = [];
  for (const docType of ["invoice", "contract"]) {
    const res = await uploadDocumentVersion(f.A.user.id, caseId, { docType, file: { name: "x.pdf", type: "application/pdf", bytes: PDF } }, "sandbox");
    if (!res.ok) throw new Error(res.code);
    tokens.push(res.linkToken);
  }
  const other = await uploadDocumentVersion(f.A.user.id, unawardedCaseId, { docType: "invoice", file: { name: "x.pdf", type: "application/pdf", bytes: PDF } }, "sandbox");
  if (!other.ok) throw new Error(other.code);
  unawardedToken = other.linkToken;
});

describe("T32 QR grants nothing", () => {
  it("two documents get two different tokens, each at least 128 bits, stored only as a hash", async () => {
    expect(tokens[0]).not.toBe(tokens[1]);
    for (const t of tokens) expect(Buffer.from(t, "base64url").length).toBeGreaterThanOrEqual(16);
    const links = await db.documentLink.findMany();
    expect(links).toHaveLength(3);
    for (const l of links) expect(tokens).not.toContain(l.tokenHash);
  });

  it("the QR in the rendered HTML decodes to APP_URL/q/<token> and nothing else", async () => {
    const payloads = [];
    for (const t of tokens) {
      const html = renderLayout("Výpis", "<p>Dlužník D, CZ-T32-777, 98 765 Kč</p>", "CS", await documentQrSvg(t));
      const svg = /<svg[\s\S]*?<\/svg>/.exec(html)![0];
      payloads.push(decodeQrSvg(svg));
    }
    expect(payloads).toEqual([`https://debtoria.test/q/${tokens[0]}`, `https://debtoria.test/q/${tokens[1]}`]);
    const debtor = await db.debtor.findUniqueOrThrow({ where: { id: f.D.id } });
    for (const p of payloads) {
      for (const secret of ["CZ-T32-777", "98765", "98 765", debtor.name, caseId]) expect(p).not.toContain(secret);
    }
  });

  it("resolves by the reader: owner and worker → card, counterparty with a right → work screen, others → denied, anonymous → login", async () => {
    const before = await snapshot();
    expect(await resolveDocumentLink(f.A.user.id, tokens[0])).toEqual({ kind: "card", caseId });
    expect(await resolveDocumentLink(f.A_w.user.id, tokens[0])).toEqual({ kind: "card", caseId });
    expect(await resolveDocumentLink(f.X.user.id, tokens[0])).toEqual({ kind: "work", caseId });
    expect(await resolveDocumentLink(f.Z.user.id, tokens[0])).toEqual({ kind: "denied" });
    expect(await resolveDocumentLink(f.Y.user.id, tokens[0])).toEqual({ kind: "denied" });
    expect(await resolveDocumentLink(null, tokens[0])).toEqual({ kind: "login" });
    expect(await resolveDocumentLink(f.A.user.id, "nonsense")).toEqual({ kind: "denied" });
    expect(await snapshot()).toEqual(before);
  });

  it("sends a counterparty to the work screen only when that screen lets it in", async () => {
    // The work screen /agency/cases/<id> admits by agencyWorkspaceAdmits; the resolver must agree.
    expect(await resolveDocumentLink(f.X.user.id, tokens[0])).toEqual({ kind: "work", caseId });
    expect(await agencyWorkspaceAdmits(f.X.user.id, caseId)).toBe(true);
    // A mandate right the workspace does not open, or a right kind with no screen: denied, not a 404.
    expect(await agencyWorkspaceAdmits(f.X.user.id, unawardedCaseId)).toBe(false);
    expect(await resolveDocumentLink(f.X.user.id, unawardedToken)).toEqual({ kind: "denied" });
    expect(await resolveDocumentLink(f.Y.user.id, tokens[0])).toEqual({ kind: "denied" });
    // An agency the case is awarded to but whose right is revoked is not sent there either.
    await db.caseRight.updateMany({ where: { caseId, orgId: f.X.org.id }, data: { revokedAt: new Date() } });
    expect(await resolveDocumentLink(f.X.user.id, tokens[0])).toEqual({ kind: "denied" });
    await db.caseRight.updateMany({ where: { caseId, orgId: f.X.org.id }, data: { revokedAt: null } });
  });

  it("a revoked link or a superseded version shows only 'nahrazen'", async () => {
    const [l1] = await db.documentLink.findMany({ orderBy: { createdAt: "asc" } });
    await db.documentLink.update({ where: { id: l1.id }, data: { revokedAt: new Date() } });
    expect(await resolveDocumentLink(f.A.user.id, tokens[0])).toEqual({ kind: "superseded" });

    const v2 = await db.documentLink.findFirstOrThrow({ where: { id: { not: l1.id }, documentVersion: { caseId } } });
    await db.documentVersion.update({ where: { id: v2.documentVersionId }, data: { supersededAt: new Date() } });
    expect(await resolveDocumentLink(f.A.user.id, tokens[1])).toEqual({ kind: "superseded" });
    expect(await resolveDocumentLink(null, tokens[1])).toEqual({ kind: "login" });
  });
});
