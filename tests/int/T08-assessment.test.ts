import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { channelWorld, sharedDoc, type ChannelWorld } from "./channel-setup";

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
let sessionCookie: string | undefined;
vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

const { grantAssessment, acceptAssessment, revokeAssessment, readAssessment } = await import("@/lib/services/access-grants");
const { sendStructured, sendFree } = await import("@/lib/services/channels");
const { ASSESSMENT_TERMS } = await import("@/lib/domain/visibility");
const { GET: getDoc } = await import("@/app/api/doc/[id]/route");
const { default: ChannelPage } = await import("@/app/[locale]/(panel)/panel/kanal/[id]/page");
const page = async (userId: string, id: string) => {
  await as(userId);
  return renderToStaticMarkup(await ChannelPage({ params: Promise.resolve({ locale: "cs", id }), searchParams: Promise.resolve({}) }));
};

const DAY = 86_400_000;
const PDF = Buffer.from("%PDF-1.4 redigovaná faktura");

async function as(userId: string | null) {
  sessionCookie = userId ? (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 3_600_000), mfaVerifiedAt: new Date() } })).id : undefined;
}
const download = async (userId: string | null, id: string) => {
  await as(userId);
  return getDoc(new Request(`http://localhost/api/doc/${id}`), { params: Promise.resolve({ id }) });
};

let w: ChannelWorld;
let V1: string;
let V2: string;
let grantId: string;

beforeAll(async () => {
  w = await channelWorld(db);
  await db.config.create({ data: { key: "d3", environment: "sandbox", status: "TEST", value: { u1MaxDays: 14, revealPartiesAt: "U2_CONFIRMATION", handoverPackage: "LISTED_DOCS_ONLY" } } });
  await db.debtor.update({ where: { id: w.f.D.id }, data: { vatId: "12345678", email: "dluznik@sentinel.test", phone: "+420 777 000 111" } });
  V1 = (await sharedDoc(db, w, 1)).id;
  V2 = (await sharedDoc(db, w, 2)).id;
  for (const v of [1, 2]) bucket.set(`cases/${w.caseId}/v${v}.pdf`, { content: PDF, contentType: "application/pdf" });
});

afterEach(() => {
  vi.useRealTimers();
});

const grantInput = () => ({ purpose: "posouzení koupě", docVersionIds: [V1], debtorFields: ["name", "vatId"], validUntil: new Date(Date.now() + 2 * DAY) });

describe("T08 U1 needs both sides, scope, expiry", () => {
  it("B requests; A grants only V1 for 2 days; until B accepts, B sees nothing extra", async () => {
    const { f, channel } = w;
    expect(await sendStructured(f.B.user.id, f.B.org.id, channel.B, { type: "REQUEST_ASSESSMENT" }, "sandbox")).toMatchObject({ ok: true });
    const g = await grantAssessment(f.A.user.id, f.A.org.id, channel.B, grantInput(), "sandbox");
    if (!g.ok) throw new Error(g.code);
    grantId = g.grantId;

    const b = await readAssessment(f.B.user.id, f.B.org.id, channel.B);
    expect(b).toMatchObject({ ok: true, inForce: null });
    expect(JSON.stringify(b)).not.toContain(f.D.name);
    expect(JSON.stringify(b)).not.toContain("12345678");
    expect((await download(f.B.user.id, V1)).status).toBe(403);
    expect(await sendFree(f.B.user.id, f.B.org.id, channel.B, { body: "Dobrý den" }, "sandbox")).toEqual({ ok: false, code: "STRUCTURED_ONLY" });
  });

  it("after B accepts the current terms: B sees V1, the sheet and the debtor's name and IČ; never e-mail or phone", async () => {
    const { f, channel } = w;
    expect(await acceptAssessment(f.B.user.id, f.B.org.id, grantId, ASSESSMENT_TERMS.version, "sandbox")).toEqual({ ok: true });

    const b = await readAssessment(f.B.user.id, f.B.org.id, channel.B);
    if (!b.ok || !b.inForce) throw new Error("not in force");
    expect(b.inForce.debtor).toEqual({ type: "COMPANY", countryCode: "CZ", name: f.D.name, vatId: "12345678" });
    expect(b.inForce.documents.map((d) => d.id)).toContain(V1);
    expect(b.inForce.documents.map((d) => d.id)).not.toContain(V2);
    const text = JSON.stringify(b);
    expect(text).not.toContain("dluznik@sentinel.test");
    expect(text).not.toContain("777 000 111");
    expect(text).not.toContain(f.A.org.legalName);

    const res = await download(f.B.user.id, V1);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(PDF)).toBe(true);
    expect(await db.exportLog.count({ where: { documentVersionId: V1, orgId: f.B.org.id } })).toBe(1);
  });
});

describe("T08 U1 scope: only the grantee, only the granted versions, nothing chargeable", () => {
  it("C sees nothing of B's grant: no debtor, no V1, and its own channel shows no grant", async () => {
    const { f, channel } = w;
    const c = await readAssessment(f.C.user.id, f.C.org.id, channel.C);
    expect(c).toEqual({ ok: true, side: "COUNTERPARTY", grants: [], inForce: null });
    expect(await readAssessment(f.C.user.id, f.C.org.id, channel.B)).toEqual({ ok: false, code: "NOT_FOUND" });
    expect((await download(f.C.user.id, V1)).status).toBe(403);
  });

  it("V2, shared but not granted, is not reachable by B", async () => {
    expect((await download(w.f.B.user.id, V2)).status).toBe(403);
  });

  it("the grant, the acceptance and the reads create no FeeCharge", async () => {
    expect(await db.feeCharge.count()).toBe(0);
  });

  it("the audit holds the scope and the end, and who accepted which terms", async () => {
    const granted = await db.auditLog.findFirstOrThrow({ where: { action: "assessment.granted", entityId: grantId } });
    const g = await db.accessGrant.findUniqueOrThrow({ where: { id: grantId } });
    expect(granted).toMatchObject({ actorId: w.f.A.user.id, actingForOrgId: w.f.A.org.id });
    expect(granted.identityVerificationId).toBeTruthy();
    expect(granted.representationId).toBeTruthy();
    expect(granted.metadata).toMatchObject({ scopeDocVersionIds: g.scopeDocVersionIds, scopeFields: ["name", "vatId"], validUntil: g.validUntil.toISOString() });
    expect(g.scopeDocVersionIds).toHaveLength(2); // V1 + the generated assessment sheet
    const accepted = await db.auditLog.findFirstOrThrow({ where: { action: "assessment.accepted", entityId: grantId } });
    expect(accepted).toMatchObject({ actorId: w.f.B.user.id, actingForOrgId: w.f.B.org.id, metadata: { termsVersion: ASSESSMENT_TERMS.version } });
  });

  it("shares the generated 'Výpis pro posouzení': the granted fields, never e-mail, phone or A's name", async () => {
    const b = await readAssessment(w.f.B.user.id, w.f.B.org.id, w.channel.B);
    const sheet = b.ok && b.inForce?.documents.find((d) => d.docType === "assessment-sheet");
    if (!sheet) throw new Error("no sheet");
    const res = await download(w.f.B.user.id, sheet.id);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Výpis pro posouzení");
    expect(html).toContain(w.f.D.name);
    expect(html).toContain("12345678");
    for (const s of ["dluznik@sentinel.test", "777 000 111", w.f.A.org.legalName, "CZ-A12-F1"]) expect(html).not.toContain(s);
  });
});

describe("T08 U1 refusals", () => {
  it("refuses an end beyond Config.d3.u1MaxDays, an OWNER_ONLY version, an unknown field, and writes nothing", async () => {
    const { f, channel } = w;
    const before = await db.accessGrant.count();
    const owned = (await sharedDoc(db, w, 3, "OWNER_ONLY")).id;
    expect(await grantAssessment(f.A.user.id, f.A.org.id, channel.C, { ...grantInput(), validUntil: new Date(Date.now() + 15 * DAY) }, "sandbox")).toEqual({ ok: false, code: "VALIDITY_TOO_LONG" });
    expect(await grantAssessment(f.A.user.id, f.A.org.id, channel.C, { ...grantInput(), docVersionIds: [owned] }, "sandbox")).toEqual({ ok: false, code: "DOCUMENT_NOT_SHAREABLE" });
    expect(await grantAssessment(f.A.user.id, f.A.org.id, channel.C, { ...grantInput(), debtorFields: ["email"] }, "sandbox")).toEqual({ ok: false, code: "INVALID_SCOPE" });
    // An earlier sheet carries the fields of its own grant, so it is never put into another one.
    const sheet = await db.documentVersion.findFirstOrThrow({ where: { docType: "assessment-sheet" } });
    expect(await grantAssessment(f.A.user.id, f.A.org.id, channel.C, { ...grantInput(), docVersionIds: [sheet.id] }, "sandbox")).toEqual({ ok: false, code: "DOCUMENT_NOT_SHAREABLE" });
    expect(await grantAssessment(f.A.user.id, f.A.org.id, channel.C, { ...grantInput(), validUntil: new Date(Date.now() - 1) }, "sandbox")).toEqual({ ok: false, code: "INVALID_SCOPE" });
    expect(await db.accessGrant.count()).toBe(before);
  });

  it("only the owner's acting person grants: the worker, Z and the counterparty are refused", async () => {
    const { f, channel } = w;
    expect(await grantAssessment(f.A_w.user.id, f.A.org.id, channel.C, grantInput(), "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await grantAssessment(f.Z.user.id, f.Z.org.id, channel.C, grantInput(), "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await grantAssessment(f.C.user.id, f.C.org.id, channel.C, grantInput(), "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await grantAssessment(null, f.A.org.id, channel.C, grantInput(), "sandbox")).toEqual({ ok: false, code: "UNAUTHENTICATED" });
  });

  it("accepting needs the grantee firm and the terms version shown; once only", async () => {
    const { f, channel } = w;
    const g = await grantAssessment(f.A.user.id, f.A.org.id, channel.C, grantInput(), "sandbox");
    if (!g.ok) throw new Error(g.code);
    expect(await acceptAssessment(f.B.user.id, f.B.org.id, g.grantId, ASSESSMENT_TERMS.version, "sandbox")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await acceptAssessment(f.C.user.id, f.C.org.id, g.grantId, "u1-terms@0", "sandbox")).toEqual({ ok: false, code: "TERMS_OUTDATED" });
    expect(await acceptAssessment(f.C.user.id, f.C.org.id, g.grantId, ASSESSMENT_TERMS.version, "sandbox")).toEqual({ ok: true });
    expect(await acceptAssessment(f.C.user.id, f.C.org.id, g.grantId, ASSESSMENT_TERMS.version, "sandbox")).toEqual({ ok: false, code: "NOT_OPEN" });
    expect(await revokeAssessment(f.C.user.id, f.C.org.id, g.grantId, "", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await revokeAssessment(f.A.user.id, f.A.org.id, g.grantId, "konec", "sandbox")).toEqual({ ok: true });
  });
});

describe("T08 channel page /panel/kanal/[id]", () => {
  it("B's page shows the debtor and links V1 and the sheet through /api/doc; never V2", async () => {
    const html = await page(w.f.B.user.id, w.channel.B);
    expect(html).toContain(w.f.D.name);
    expect(html).toContain(`/api/doc/${V1}`);
    expect(html).not.toContain(V2);
    expect(html).not.toContain("dluznik@sentinel.test");
  });

  it("C's page has none of it", async () => {
    const html = await page(w.f.C.user.id, w.channel.C);
    expect(html).not.toContain(w.f.D.name);
    expect(html).not.toContain(V1);
  });

  it("A's page offers the grant form with the shareable versions and lists B's grant with a revoke button", async () => {
    const html = await page(w.f.A.user.id, w.channel.B);
    expect(html).toContain(`value="${V1}"`);
    expect(html).toContain(`value="${V2}"`);
    expect(html).toContain(`name="grantId" value="${grantId}"`);
  });

  it("an offered grant shows B the terms to accept, with their version", async () => {
    const g = await grantAssessment(w.f.A.user.id, w.f.A.org.id, w.channel.C, grantInput(), "sandbox");
    if (!g.ok) throw new Error(g.code);
    const html = await page(w.f.C.user.id, w.channel.C);
    expect(html).toContain(ASSESSMENT_TERMS.cs);
    expect(html).toContain(`value="${ASSESSMENT_TERMS.version}"`);
    expect(html).not.toContain(w.f.D.name);
  });
});

describe("T08 U1 review fixes", () => {
  it("B's assessment sheet cannot be attached in C's channel, even once C has its own grant", async () => {
    const { f, channel } = w;
    const g = await grantAssessment(f.A.user.id, f.A.org.id, channel.C, grantInput(), "sandbox");
    if (!g.ok) throw new Error(g.code);
    expect(await acceptAssessment(f.C.user.id, f.C.org.id, g.grantId, ASSESSMENT_TERMS.version, "sandbox")).toEqual({ ok: true });
    const bGrant = await db.accessGrant.findUniqueOrThrow({ where: { id: grantId } });
    const bSheet = await db.documentVersion.findFirstOrThrow({ where: { id: { in: bGrant.scopeDocVersionIds }, docType: "assessment-sheet" } });

    const { shareableAttachments } = await import("@/lib/services/channels");
    const files = await shareableAttachments(f.A.user.id, f.A.org.id, channel.C);
    expect(files.map((d) => d.id)).toContain(V1);
    expect(files.some((d) => d.docType === "assessment-sheet")).toBe(false);
    expect(await sendFree(f.A.user.id, f.A.org.id, channel.C, { attachmentDocVersionId: bSheet.id }, "sandbox")).toEqual({ ok: false, code: "ATTACHMENT_NOT_SHAREABLE" });
    expect((await download(f.C.user.id, bSheet.id)).status).toBe(403);
    expect(await revokeAssessment(f.A.user.id, f.A.org.id, g.grantId, "konec", "sandbox")).toEqual({ ok: true });
  });

  it("a grant offered under older terms cannot be accepted, and its page shows no Accept button", async () => {
    const { f, channel } = w;
    const g = await grantAssessment(f.A.user.id, f.A.org.id, channel.C, grantInput(), "sandbox");
    if (!g.ok) throw new Error(g.code);
    await db.accessGrant.update({ where: { id: g.grantId }, data: { termsVersion: "u1-terms@0" } });
    const html = await page(f.C.user.id, channel.C);
    expect(html).not.toContain(`name="grantId" value="${g.grantId}"`);
    expect(await acceptAssessment(f.C.user.id, f.C.org.id, g.grantId, "u1-terms@0", "sandbox")).toEqual({ ok: false, code: "TERMS_OUTDATED" });
  });
});
