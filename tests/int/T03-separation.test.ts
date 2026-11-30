import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { readCaseCard, readCaseMessages } from "@/lib/services/case-read";
import { approveDeal, confirmDeal } from "@/lib/services/deals";
import { placeOrder } from "@/lib/services/orders";
import { GET as getCard } from "@/app/api/panel/cases/[id]/route";
import { GET as getMessages } from "@/app/api/panel/cases/[id]/messages/route";
import { GET as getFile } from "@/app/api/files/[...key]/route";
import { GET as getDoc } from "@/app/api/doc/[id]/route";
import { uploadDocumentVersion } from "@/lib/services/documents";
import { openSupportAccess } from "@/lib/services/support-access";
import { createFixtures, type Fixtures } from "./fixtures";
import { dealOnCase } from "./deal-setup";

// The routes read the session cookie through next/headers; the session row itself is real.
let sessionCookie: string | undefined;
vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", () => ({ env: { APP_ENV: "sandbox" } }));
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
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

async function signIn(userId: string) {
  const s = await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 60_000), mfaVerifiedAt: new Date() } });
  sessionCookie = s.id;
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const req = (path: string) => new Request(`http://localhost${path}`);

// Values that must never reach another firm: any of them in a refusal body is a leak.
const SENTINELS = ["CZ-T03-A1", "CZ-T03-A2", "123456.78", "Dlužník D", "Zpráva dlužníkovi T03"];

function expectNoCaseData(body: unknown) {
  const text = JSON.stringify(body);
  for (const s of SENTINELS) expect(text).not.toContain(s);
  for (const key of ["reference", "amount", "debtor", "debtorName", "messages"]) expect(text).not.toContain(`"${key}"`);
}

let f: Fixtures;
let assigned: string;
let unassigned: string;
let dealVersion: string;

beforeAll(async () => {
  f = await createFixtures(db);
  const mk = (reference: string) =>
    db.case.create({
      data: {
        reference,
        ownerOrgId: f.A.org.id,
        debtorId: f.D.id,
        jurisdiction: "CZ",
        language: "CS",
        amount: "123456.78",
        currency: "CZK",
        communications: { create: { agencyId: "agency-x", channel: "email", body: "Zpráva dlužníkovi T03" } },
      },
      select: { id: true },
    });
  assigned = (await mk("CZ-T03-A1")).id;
  unassigned = (await mk("CZ-T03-A2")).id;
  await db.caseAssignment.create({ data: { caseId: assigned, userId: f.A_w.user.id } });
  dealVersion = await dealOnCase(db, assigned, f.A, f.B);
});

describe("T03 firm separation, worker limits", () => {
  it("refuses Z A's case card and message list through the service, with no case data", async () => {
    const card = await readCaseCard(f.Z.user.id, assigned);
    const messages = await readCaseMessages(f.Z.user.id, assigned);
    expect(card).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(messages).toEqual({ ok: false, code: "NOT_FOUND" });
    expectNoCaseData(card);
    expectNoCaseData(messages);
  });

  it("lets A read the card and the messages of its own case", async () => {
    const card = await readCaseCard(f.A.user.id, unassigned);
    expect(card).toMatchObject({ ok: true, value: { reference: "CZ-T03-A2", amount: "123456.78", debtorName: "Dlužník D s.r.o." } });
    const messages = await readCaseMessages(f.A.user.id, unassigned);
    expect(messages).toMatchObject({ ok: true, value: [{ body: "Zpráva dlužníkovi T03" }] });
  });

  it("lets worker A-w read an assigned case and refuses an unassigned one", async () => {
    expect(await readCaseCard(f.A_w.user.id, assigned)).toMatchObject({ ok: true, value: { reference: "CZ-T03-A1" } });
    const refused = await readCaseCard(f.A_w.user.id, unassigned);
    expect(refused).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await readCaseMessages(f.A_w.user.id, unassigned)).toEqual({ ok: false, code: "FORBIDDEN" });
  });

  it("refuses worker A-w approveDeal, confirmDeal and placeOrder, even on an assigned case", async () => {
    expect(await approveDeal(f.A_w.user.id, f.A.org.id, dealVersion, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await confirmDeal(f.A_w.user.id, f.A.org.id, dealVersion, "aw-1", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await placeOrder(f.A_w.user.id, f.A.org.id, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
  });

  it("lets owner A past the policy on approveDeal and placeOrder (placeOrder stub: NOT_IMPLEMENTED)", async () => {
    expect(await approveDeal(f.A.user.id, f.A.org.id, dealVersion, "sandbox")).toEqual({ ok: true, status: "AWAITING_COUNTERPARTY" });
    expect(await placeOrder(f.A.user.id, f.A.org.id, "sandbox")).toEqual({ ok: false, code: "NOT_IMPLEMENTED" });
  });

  it("reloads state on every call: an assignment removed now is refused on the next call", async () => {
    expect((await readCaseCard(f.A_w.user.id, assigned)).ok).toBe(true);
    await db.caseAssignment.deleteMany({ where: { caseId: assigned, userId: f.A_w.user.id } });
    expect(await readCaseCard(f.A_w.user.id, assigned)).toEqual({ ok: false, code: "FORBIDDEN" });
    await db.caseAssignment.create({ data: { caseId: assigned, userId: f.A_w.user.id } });
  });

  it("returns NOT_FOUND for an unknown case and UNAUTHENTICATED without a user", async () => {
    expect(await readCaseCard(f.A.user.id, "no-such-case")).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(await readCaseCard(null, assigned)).toEqual({ ok: false, code: "UNAUTHENTICATED" });
  });

  it("refuses Z A's case card and message list through the route: 404, body without case data", async () => {
    await signIn(f.Z.user.id);
    for (const res of [
      await getCard(req(`/api/panel/cases/${assigned}`), params(assigned)),
      await getMessages(req(`/api/panel/cases/${assigned}/messages`), params(assigned)),
    ]) {
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body).toEqual({ error: "NOT_FOUND" });
      expectNoCaseData(body);
    }
  });

  it("serves worker A-w an assigned case (200) and refuses an unassigned one (403) through the route", async () => {
    await signIn(f.A_w.user.id);
    const ok = await getCard(req(`/api/panel/cases/${assigned}`), params(assigned));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ reference: "CZ-T03-A1" });
    const refused = await getCard(req(`/api/panel/cases/${unassigned}`), params(unassigned));
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "FORBIDDEN" });
  });

  it("answers 401 without a session", async () => {
    sessionCookie = undefined;
    const res = await getMessages(req(`/api/panel/cases/${assigned}/messages`), params(assigned));
    expect(res.status).toBe(401);
  });
});

describe("T03 export separation: /api/doc and /api/files", () => {
  const EVIDENCE = "Faktura dlužníka T03";
  let key: string;
  let versionId: string;
  const file = (k: string) => getFile(req(`/api/files/${k}`), { params: Promise.resolve({ key: k.split("/") }) });
  const doc = (id: string) => getDoc(req(`/api/doc/${id}`), params(id));

  beforeAll(async () => {
    key = `case/${unassigned}/evidence/abc-faktura.pdf`;
    bucket.set(key, { content: Buffer.from(EVIDENCE), contentType: "application/pdf" });
    bucket.set(`representations/${f.A.org.id}/x.pdf`, { content: Buffer.from(EVIDENCE), contentType: "application/pdf" });
    const up = await uploadDocumentVersion(f.A.user.id, assigned, { docType: "invoice", file: { name: "f.pdf", type: "application/pdf", bytes: Buffer.from(EVIDENCE) } }, "sandbox");
    versionId = (up as { id: string }).id;
  });

  it("A reads its own case file through /api/files", async () => {
    await signIn(f.A.user.id);
    const res = await file(key);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(EVIDENCE);
  });

  it("Z with a guessed MinIO key gets 403 and no bytes; anonymous gets 401", async () => {
    await signIn(f.Z.user.id);
    const z = await file(key);
    expect(z.status).toBe(403);
    expect(await z.text()).not.toContain(EVIDENCE);
    sessionCookie = undefined;
    const anon = await file(key);
    expect(anon.status).toBe(401);
    expect(await anon.text()).not.toContain(EVIDENCE);
  });

  it("support without a SupportAccess row gets 403, also for keys outside case/", async () => {
    await signIn(f.S.user.id);
    for (const k of [key, `representations/${f.A.org.id}/x.pdf`]) {
      const res = await file(k);
      expect(res.status).toBe(403);
      expect(await res.text()).not.toContain(EVIDENCE);
    }
  });

  it("support with a reason reads the case file: 200 and an audit row with the reason", async () => {
    expect(await openSupportAccess(f.S.user.id, unassigned, "tiket 7: kontrola přílohy", "sandbox")).toMatchObject({ ok: true });
    await signIn(f.S.user.id);
    const res = await file(key);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(EVIDENCE);
    const rows = await db.auditLog.findMany({ where: { action: "support.file.read", actorId: f.S.user.id } });
    expect(rows).toEqual([expect.objectContaining({ reason: "tiket 7: kontrola přílohy" })]);
    // The opening covers that one case only.
    expect((await file(`case/${assigned}/evidence/none.pdf`)).status).toBe(403);
  });

  it("Z gets 403 for A's document version; worker A-w gets it on the assigned case, logged", async () => {
    await signIn(f.Z.user.id);
    expect((await doc(versionId)).status).toBe(403);
    await signIn(f.A_w.user.id);
    expect((await doc(versionId)).status).toBe(200);
    expect(await db.exportLog.count({ where: { documentVersionId: versionId, userId: f.A_w.user.id, orgId: f.A.org.id } })).toBe(1);
  });
});
