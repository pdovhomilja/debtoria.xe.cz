import { beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { readCaseCard, readCaseMessages } from "@/lib/services/case-read";
import { approveDeal } from "@/lib/services/deals";
import { placeOrder } from "@/lib/services/orders";
import { GET as getCard } from "@/app/api/panel/cases/[id]/route";
import { GET as getMessages } from "@/app/api/panel/cases/[id]/messages/route";
import { createFixtures, type Fixtures } from "./fixtures";

// The routes read the session cookie through next/headers; the session row itself is real.
let sessionCookie: string | undefined;
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));

async function signIn(userId: string) {
  const s = await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 60_000) } });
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

beforeAll(async () => {
  f = await createFixtures(db);
  const mk = (reference: string) =>
    db.case.create({
      data: {
        reference,
        creditorOrgId: f.A.org.id,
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

  it("refuses worker A-w approveDeal and placeOrder, even on an assigned case", async () => {
    expect(await approveDeal(f.A_w.user.id, assigned, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await placeOrder(f.A_w.user.id, f.A.org.id, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
  });

  it("lets owner A past the policy on approveDeal and placeOrder (stubs: NOT_IMPLEMENTED)", async () => {
    expect(await approveDeal(f.A.user.id, assigned, "sandbox")).toEqual({ ok: false, code: "NOT_IMPLEMENTED" });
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
