import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { FakeBillingProvider } from "@/lib/providers/fakes/billing";
import type { AuditExportRow as Row } from "@/lib/services/audit-export";
import { dealOnCase, dealWorld, type DealWorld } from "./deal-setup";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
// The handover stores the signed mandate contract (C03): an in-memory bucket stands in for MinIO.
vi.mock("@/lib/providers/storage", () => {
  const bucket = new Map<string, { content: Buffer; contentType: string }>();
  return { storage: { put: async (key: string, content: Buffer, contentType: string) => void bucket.set(key, { content, contentType }), get: async (key: string) => bucket.get(key)! } };
});
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { approveDeal, confirmDeal } = await import("@/lib/services/deals");
const { runHandover } = await import("@/lib/services/handover");
const { exportCaseAudit, auditExportCsv } = await import("@/lib/services/audit-export");
const { GET } = await import("@/app/api/admin/audit-export/route");
const { default: AuditPage } = await import("@/app/[locale]/admin/audit/page");

const get = async (userId: string | null, query: Record<string, string>) => {
  sessionCookie = userId ? (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id : undefined;
  return GET(new Request(`https://app.test/api/admin/audit-export?${new URLSearchParams(query)}`));
};

// Debtor PII and document text that must never reach the export or the console.
const SENTINELS = ["Dlužník D s.r.o.", "d@fixtures.test", "CZ99887766", "TEXT-OF-INVOICE-4711", "faktura-dluznik.pdf"];

const D2 = { bindingMoment: "SECOND_APPROVAL", feePaidBeforeU3: false, purchasePriceBeforeU3: true, contractSignature: "SANDBOX_QES", completionVerifiedBy: "SUPPORT" };

let w: DealWorld;
let caseId: string;
let console_: string[] = [];

// A COLLECT deal of A with B on its own case, with a document and a U1 grant, agreed and handed over:
// the whole chain claim item → document → offer → grant → deal → versions → approvals → fee charge → handover → right.
beforeAll(async () => {
  w = await dealWorld(db);
  const { f } = w;
  await db.config.create({ data: { key: "d2", environment: "sandbox", status: "TEST", value: D2 } });
  await db.debtor.update({ where: { id: f.D.id }, data: { vatId: "CZ99887766" } });
  const kase = await db.case.create({
    data: { reference: "CZ-A20-1", ownerOrgId: f.A.org.id, debtorId: f.D.id, jurisdiction: "CZ", language: "CS", amount: "1000.00", currency: "CZK", description: "TEXT-OF-INVOICE-4711" },
  });
  caseId = kase.id;
  await db.documentVersion.create({
    data: {
      caseId, docType: "INVOICE", version: 1, authorUserId: f.A.user.id, authorRole: "OWNER", purpose: "TEXT-OF-INVOICE-4711",
      visibility: "OWNER_ONLY", origin: "UPLOADED", objectKey: `cases/${caseId}/faktura-dluznik.pdf`, sha256: "a".repeat(64),
    },
  });
  await db.claimItem.create({
    data: { caseId, ownerOrgId: f.A.org.id, sourceId: "FV-A20-1", principal: "1000.00", currency: "CZK", dueDate: new Date("2026-06-29"), description: "TEXT-OF-INVOICE-4711", confirmedById: f.A.user.id, confirmedAt: new Date() },
  });
  const versionId = await dealOnCase(db, caseId, f.A, f.B);
  const offer = await db.offer.findFirstOrThrow({ where: { caseId } });
  await db.accessGrant.create({
    data: { offerId: offer.id, granteeOrgId: f.B.org.id, purpose: "TEXT-OF-INVOICE-4711", validUntil: new Date(Date.now() + 86_400_000), ownerApprovedById: f.A.user.id, ownerApprovedAt: new Date(), granteeAcceptedAt: new Date(), termsVersion: "test@1" },
  });
  expect(await approveDeal(f.A.user.id, f.A.org.id, versionId, "sandbox")).toMatchObject({ ok: true });
  const agreed = await confirmDeal(f.B.user.id, f.B.org.id, versionId, "a20-agree", "sandbox");
  if (!agreed.ok) throw new Error(agreed.code);
  expect(await runHandover(f.B.user.id, f.B.org.id, agreed.dealId, "sandbox", new FakeBillingProvider())).toMatchObject({ status: "DONE" });
  // A legacy audit row that carries PII in its metadata and reason (written before v1's rules).
  await db.auditLog.create({ data: { action: "case.create", entityType: "Case", entityId: caseId, metadata: { debtorName: "Dlužník D s.r.o.", email: "d@fixtures.test" }, reason: "TEXT-OF-INVOICE-4711" } });

  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void console_.push(args.map(String).join(" ")));
  }
});

afterEach(() => {
  for (const s of [...SENTINELS, ...WALKTHROUGH_SENTINELS]) expect(console_.join("\n")).not.toContain(s);
  console_ = [];
});


describe("T36 audit export for an authorised controller", () => {
  it("for a handed-over deal the export holds an unbroken chain of IDs from the case to the CaseRight", async () => {
    const r = await exportCaseAudit(w.f.S.user.id, caseId, "kontrola ČNB", "sandbox");
    if (!r.ok) throw new Error(r.code);
    const chain = r.rows.filter((x) => x.section === "chain");
    expect(chain.map((x) => x.stage)).toEqual(["CASE", "CLAIM_ITEM", "DOCUMENT", "OFFER", "CHANNEL", "GRANT", "DEAL", "VERSION", "APPROVAL", "APPROVAL", "FEE_CHARGE", "HANDOVER", "RIGHT"]);

    // Every link points at a row of the export, up to the case.
    const byId = new Map(chain.map((x) => [x.entityId, x]));
    for (const x of chain.filter((c) => c.stage !== "CASE")) expect(byId.get(x.parentId!), `${x.stage} ${x.entityId}`).toBeDefined();
    const up = (x: Row): string[] => (x.parentId ? [x.stage, ...up(byId.get(x.parentId)!)] : [x.stage]);
    const right = chain.find((x) => x.stage === "RIGHT")!;
    expect(up(right)).toEqual(["RIGHT", "DEAL", "OFFER", "CASE"]);
    expect(up(chain.find((x) => x.stage === "APPROVAL")!)).toEqual(["APPROVAL", "VERSION", "DEAL", "OFFER", "CASE"]);
    expect(up(chain.find((x) => x.stage === "FEE_CHARGE")!)).toEqual(["FEE_CHARGE", "DEAL", "OFFER", "CASE"]);
    expect(up(chain.find((x) => x.stage === "HANDOVER")!)).toEqual(["HANDOVER", "DEAL", "OFFER", "CASE"]);
    expect(right).toMatchObject({ entityType: "CaseRight", orgId: w.f.B.org.id });
  });

  it("every approval row names user, org, identity, representation and version", async () => {
    const r = await exportCaseAudit(w.f.S.user.id, caseId, "kontrola ČNB", "sandbox");
    if (!r.ok) throw new Error(r.code);
    const approvals = r.rows.filter((x) => x.stage === "APPROVAL");
    const stored = await db.approval.findMany({ where: { dealVersion: { deal: { offer: { caseId } } } } });
    expect(approvals).toHaveLength(2);
    expect(approvals.map((a) => ({ id: a.entityId, user: a.actorId, org: a.orgId, identity: a.identityVerificationId, representation: a.representationId, version: a.dealVersionId })).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      stored.map((s) => ({ id: s.id, user: s.userId, org: s.orgId, identity: s.identityVerificationId, representation: s.representationId, version: s.dealVersionId })).sort((a, b) => a.id.localeCompare(b.id)),
    );
    expect(new Set(approvals.map((a) => a.orgId))).toEqual(new Set([w.f.A.org.id, w.f.B.org.id]));
    for (const a of approvals) for (const k of ["actorId", "orgId", "identityVerificationId", "representationId", "dealVersionId"] as const) expect(a[k]).toBeTruthy();
  });
  it("the sentinel check finds no debtor PII and no document text in the JSON or CSV; free text leaves as hashes", async () => {
    const r = await exportCaseAudit(w.f.S.user.id, caseId, "kontrola ČNB", "sandbox");
    if (!r.ok) throw new Error(r.code);
    const json = JSON.stringify(r.rows);
    const csv = auditExportCsv(r.rows);
    for (const s of SENTINELS) {
      expect(json).not.toContain(s);
      expect(csv).not.toContain(s);
    }
    const legacy = r.rows.find((x) => x.section === "audit" && x.stage === "case.create")!;
    expect(legacy).toMatchObject({ parentId: caseId, hash: expect.stringMatching(/^[0-9a-f]{64}$/), reasonSha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(r.rows.filter((x) => x.section === "audit").map((x) => x.stage)).toEqual(expect.arrayContaining(["offer.publishCollect", "offer.interest", "deal.version", "deal.approve", "deal.agree", "handover.done"]));
    expect(csv.split("\n")[0]).toBe("section,stage,entityType,entityId,parentId,at,actorId,orgId,identityVerificationId,representationId,dealVersionId,hash,reasonSha256,environment");
    expect(csv.trimEnd().split("\n")).toHaveLength(r.rows.length + 1);
  });

  it("support only, with a reason; each export is audited with its reason and an ExportLog row, refusals write nothing", async () => {
    const { f } = w;
    const exports = () => db.auditLog.count({ where: { action: "audit.export", entityId: caseId } });
    const before = await exports();
    expect(await exportCaseAudit(f.A.user.id, caseId, "chci to", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await exportCaseAudit(f.S.user.id, caseId, "   ", "sandbox")).toEqual({ ok: false, code: "REASON_REQUIRED" });
    expect(await exportCaseAudit(f.S.user.id, "no-such-case", "kontrola", "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await exports()).toBe(before);

    const logs = await db.exportLog.count({ where: { userId: f.S.user.id, kind: "AUDIT_EXPORT" } });
    expect(await exportCaseAudit(f.S.user.id, caseId, "kontrola ČNB 2026/7", "sandbox")).toMatchObject({ ok: true });
    expect(await db.auditLog.findFirstOrThrow({ where: { action: "audit.export", entityId: caseId }, orderBy: { createdAt: "desc" } })).toMatchObject({
      actorId: f.S.user.id, entityType: "Case", reason: "kontrola ČNB 2026/7", environment: "sandbox",
    });
    expect(await exports()).toBe(before + 1);
    expect(await db.exportLog.count({ where: { userId: f.S.user.id, kind: "AUDIT_EXPORT", orgId: f.A.org.id } })).toBe(logs + 1);
  });
  it("the route: JSON or CSV for support with a reason; 401 anonymous, 403 others, 400 without case or reason, 404 unknown case", async () => {
    const { f } = w;
    const json = await get(f.S.user.id, { caseId, reason: "kontrola ČNB" });
    expect(json.status).toBe(200);
    expect(json.headers.get("cache-control")).toBe("private, no-store");
    const body = await json.text();
    expect(JSON.parse(body)).toMatchObject({ caseId, rows: expect.arrayContaining([expect.objectContaining({ stage: "RIGHT", entityType: "CaseRight" })]) });

    const csv = await get(f.S.user.id, { caseId, reason: "kontrola ČNB", format: "csv" });
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(csv.headers.get("content-disposition")).toBe(`attachment; filename="audit-${caseId}.csv"`);
    const text = await csv.text();
    expect(text.split("\n")[0]).toMatch(/^section,stage,entityType,entityId,parentId/);
    for (const s of SENTINELS) {
      expect(body).not.toContain(s);
      expect(text).not.toContain(s);
    }

    expect((await get(null, { caseId, reason: "x" })).status).toBe(401);
    expect((await get(f.A.user.id, { caseId, reason: "x" })).status).toBe(403);
    expect((await get(f.S.user.id, { caseId })).status).toBe(400);
    expect((await get(f.S.user.id, { reason: "x" })).status).toBe(400);
    expect((await get(f.S.user.id, { caseId: "no-such-case", reason: "x" })).status).toBe(404);
  });
  it("the /admin/audit screen offers support the export form: case ID and reason required, CSV or JSON, to the route", async () => {
    sessionCookie = (await db.session.create({ data: { userId: w.f.S.user.id, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id;
    const html = renderToStaticMarkup(await AuditPage({ params: Promise.resolve({ locale: "cs" }), searchParams: Promise.resolve({}) }));
    expect(html).toContain('action="/api/admin/audit-export" method="get"');
    expect(html).toMatch(/<input(?=[^>]*required)[^>]*name="caseId"/);
    expect(html).toMatch(/<input(?=[^>]*required)[^>]*name="reason"/);
    expect(html).toMatch(/<button(?=[^>]*name="format")[^>]*value="csv"/);
    expect(html).toMatch(/<button(?=[^>]*name="format")[^>]*value="json"/);
  });
});

// ---------- the BMW walkthrough (E05) ----------
// The spec's T36: on two separate clones of F1, finish the agency and the sale (with the fee and the buyer
// continuing), then export the audit for an authorised controller. The walkthrough is the script Pavel runs
// (scripts/acceptance-walkthrough.ts); here it runs on the same world with MinIO stood in.
const { runWalkthrough, WALKTHROUGH_SENTINELS } = await import("@/scripts/acceptance-walkthrough");

describe("T36 audit of the whole walkthrough (E05)", () => {
  const stdout: string[] = [];
  let r: Awaited<ReturnType<typeof runWalkthrough>>;

  beforeAll(async () => {
    r = await runWalkthrough(db, w.f, (line) => void stdout.push(line));
  }, 120_000);

  it("F1 runs through SPRAVOVAT to the attorney order on both clones: four invoices, 400 000 Kč, interest, reminder and issued pre-suit letter sent, lawsuit draft ordered", async () => {
    for (const caseId of [r.agency.caseId, r.sale.caseId]) {
      const items = await db.claimItem.findMany({ where: { caseId } });
      expect(items).toHaveLength(4);
      expect(items.reduce((s, i) => s + Number(i.principal), 0)).toBe(400_000);
      const kase = await db.case.findUniqueOrThrow({ where: { id: caseId } });
      expect(kase).toMatchObject({ interestMode: "STATUTORY", manageStage: "LAWSUIT_DRAFTED" });
      const docTypes = (await db.documentVersion.findMany({ where: { caseId } })).map((d) => d.docType);
      expect(docTypes).toEqual(expect.arrayContaining(["invoice", "reminder", "presuit-draft", "presuit-issued", "lawsuit-draft"]));
      const sent = await db.dispatch.findMany({ where: { documentVersion: { caseId } }, include: { documentVersion: { select: { docType: true } } } });
      expect(sent.map((d) => [d.documentVersion.docType, d.status]).sort()).toEqual([["presuit-issued", "ACCEPTED"], ["reminder", "ACCEPTED"]]);
      const orders = await db.legalOrder.findMany({ where: { caseId }, orderBy: { createdAt: "asc" } });
      expect(orders.map((o) => [o.scope, o.status])).toEqual([["REVIEW_PRESUIT", "ISSUED"], ["REVIEW_LAWSUIT", "REQUESTED"]]);
    }
    expect(r.interestTotal).toMatch(/^4\d{5}\.\d{2}$/); // 400 000 Kč principal plus statutory interest
  });

  it("clone 1 is handed to agency X (mandate right, one fee); clone 2 is sold to B, who continues in SPRAVOVAT with a payment", async () => {
    const { f } = w;
    const agencyDeal = await db.deal.findUniqueOrThrow({ where: { id: r.agency.dealId }, include: { offer: true } });
    expect(agencyDeal).toMatchObject({ status: "HANDED_OVER", counterpartyOrgId: f.X.org.id, offer: { type: "COLLECT", caseId: r.agency.caseId } });
    expect(await db.caseRight.count({ where: { caseId: r.agency.caseId, orgId: f.X.org.id, kind: "AGENCY_MANDATE", revokedAt: null } })).toBe(1);
    expect(await db.feeCharge.count({ where: { dealId: r.agency.dealId } })).toBe(1);

    const saleDeal = await db.deal.findUniqueOrThrow({ where: { id: r.sale.dealId }, include: { offer: true } });
    expect(saleDeal).toMatchObject({ status: "HANDED_OVER", counterpartyOrgId: f.B.org.id, offer: { type: "SELL", caseId: r.sale.caseId } });
    expect(await db.case.findUniqueOrThrow({ where: { id: r.sale.caseId }, select: { ownerOrgId: true, origin: true } })).toEqual({ ownerOrgId: f.B.org.id, origin: "PURCHASED" });
    expect(await db.feeCharge.count({ where: { dealId: r.sale.dealId } })).toBe(1);
    expect(await db.purchasePriceRecord.findUniqueOrThrow({ where: { dealId: r.sale.dealId } })).toMatchObject({ evidenceDocVersionId: expect.any(String) });
    const payments = await db.payment.findMany({ where: { caseId: r.sale.caseId } });
    expect(payments.map((p) => p.amount.toFixed(2))).toEqual(["50000.00"]);
    expect(await db.auditLog.count({ where: { action: "payment.record", entityId: payments[0].id, actorId: f.B.user.id, actingForOrgId: f.B.org.id } })).toBe(1);
  });

  it("the audit export of each clone has an unbroken chain of IDs from the four invoices to the handover", async () => {
    for (const { caseId, dealId } of [r.agency, r.sale]) {
      const x = await exportCaseAudit(w.f.S.user.id, caseId, "akceptace E05", "sandbox");
      if (!x.ok) throw new Error(x.code);
      const chain = x.rows.filter((c) => c.section === "chain");
      const byId = new Map(chain.map((c) => [c.entityId, c]));
      for (const c of chain.filter((c) => c.stage !== "CASE")) expect(byId.get(c.parentId!), `${c.stage} ${c.entityId}`).toBeDefined();
      const up = (c: Row): string[] => (c.parentId ? [c.stage, ...up(byId.get(c.parentId)!)] : [c.stage]);

      const invoices = chain.filter((c) => c.stage === "CLAIM_ITEM");
      expect(invoices).toHaveLength(4);
      for (const i of invoices) expect(up(i)).toEqual(["CLAIM_ITEM", "CASE"]);
      const handover = chain.find((c) => c.stage === "HANDOVER" && c.parentId === dealId)!;
      expect(up(handover)).toEqual(["HANDOVER", "DEAL", "OFFER", "CASE"]);
      expect(up(chain.find((c) => c.stage === "FEE_CHARGE" && c.parentId === dealId)!)).toEqual(["FEE_CHARGE", "DEAL", "OFFER", "CASE"]);
      const approvals = chain.filter((c) => c.stage === "APPROVAL" && byId.get(c.parentId!)!.parentId === dealId);
      expect(approvals).toHaveLength(2);
      for (const a of approvals) for (const k of ["actorId", "orgId", "identityVerificationId", "representationId", "dealVersionId"] as const) expect(a[k]).toBeTruthy();
      expect(chain.filter((c) => c.stage === "RIGHT" && c.parentId === dealId)).not.toHaveLength(0);

      const json = JSON.stringify(x.rows);
      for (const s of [...SENTINELS, ...WALKTHROUGH_SENTINELS]) expect(json).not.toContain(s);
    }
  });

  it("the captured stdout names steps, IDs and amounts only: no sentinel PII", () => {
    const text = stdout.join("\n");
    expect(text).toContain(r.agency.caseId);
    expect(text).toContain(r.sale.caseId);
    expect(text).toMatch(/hotovo|done/i);
    for (const s of [...SENTINELS, ...WALKTHROUGH_SENTINELS]) expect(text).not.toContain(s);
  });
});
