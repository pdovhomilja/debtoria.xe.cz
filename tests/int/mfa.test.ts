import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { dealWorld, type DealWorld } from "./deal-setup";

let sessionCookie: string | undefined;
vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined) }),
}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/providers/storage", () => ({ storage: { get: async () => ({ content: Buffer.from(""), contentType: "application/pdf" }) } }));

const { proposeTerms, approveDeal, confirmDeal } = await import("@/lib/services/deals");
const { startMfaEnrolment, confirmMfaEnrolment, completeMfaLogin } = await import("@/lib/auth/mfa");
const { getSession } = await import("@/lib/auth/session");
const { saveRepoRate } = await import("@/lib/services/interest");
const { totp, base32Decode } = await import("@/lib/auth/totp");
const { vetAgencyAction } = await import("@/app/[locale]/admin/vetting/actions");
const { default: AdminHome } = await import("@/app/[locale]/admin/page");
const { default: AdminSecurityPage } = await import("@/app/[locale]/admin/zabezpeceni/page");
const { GET: evidenceGET } = await import("@/app/[locale]/admin/zastoupeni/[id]/evidence/route");
const { liveSupportCaseIds } = await import("@/lib/services/support-access");

const codeAt = (secret: string, at: Date) => totp(base32Decode(secret), Math.floor(at.getTime() / 1000));
const wrongCode = (secret: string, at: Date) => (codeAt(secret, at) === "000000" ? "111111" : "000000");

let w: DealWorld;
let v1: string;
let recovery: string[] = [];

beforeAll(async () => {
  w = await dealWorld(db);
  const { f, channel } = w;
  const p = await proposeTerms(f.A.user.id, f.A.org.id, channel.B, { price: "250000" }, "sandbox");
  if (!p.ok) throw new Error(p.code);
  v1 = p.versionId;
  expect(await approveDeal(f.A.user.id, f.A.org.id, v1, "sandbox")).toMatchObject({ ok: true });
  // B has a verified identity and representation (fixtures), but no second factor yet.
  await db.user.update({ where: { id: f.B.user.id }, data: { mfaEnabled: false } });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("E03 MFA for acting persons", () => {
  it("refuses B's final confirmation without MFA (MFA_REQUIRED), approves nothing and audits the refusal", async () => {
    const { f } = w;
    expect(await confirmDeal(f.B.user.id, f.B.org.id, v1, "no-mfa", "sandbox")).toEqual({ ok: false, code: "MFA_REQUIRED" });
    expect(await approveDeal(f.B.user.id, f.B.org.id, v1, "sandbox", "no-mfa-2")).toEqual({ ok: false, code: "MFA_REQUIRED" });
    expect(await db.approval.count({ where: { side: "COUNTERPARTY" } })).toBe(0);
    expect(await db.auditLog.count({ where: { actorId: f.B.user.id, action: "deal.approve.refused", reason: "MFA_REQUIRED" } })).toBeGreaterThan(0);
  });

  it("refuses wrong codes and locks after five: then even a valid code is refused until the lock ends", async () => {
    const { f } = w;
    const t0 = new Date("2026-12-01T10:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);
    const started = await startMfaEnrolment(f.B.user.id);
    if (!started.ok) throw new Error(started.code);
    expect(started.uri).toMatch(/^otpauth:\/\/totp\/.+\?secret=[A-Z2-7]+&issuer=Debtoria/);
    for (let i = 0; i < 4; i++) {
      expect(await confirmMfaEnrolment(f.B.user.id, wrongCode(started.secret, t0), null, "sandbox")).toEqual({ ok: false, code: "INVALID_CODE" });
    }
    expect(await confirmMfaEnrolment(f.B.user.id, wrongCode(started.secret, t0), null, "sandbox")).toEqual({ ok: false, code: "RATE_LIMITED" });
    expect(await confirmMfaEnrolment(f.B.user.id, codeAt(started.secret, t0), null, "sandbox")).toEqual({ ok: false, code: "RATE_LIMITED" });
    // Starting again does not reset the counter.
    expect(await startMfaEnrolment(f.B.user.id)).toMatchObject({ ok: true });
    expect((await db.user.findUniqueOrThrow({ where: { id: f.B.user.id } })).mfaEnabled).toBe(false);
    expect(await confirmDeal(f.B.user.id, f.B.org.id, v1, "locked", "sandbox")).toEqual({ ok: false, code: "MFA_REQUIRED" });
    expect(await db.auditLog.count({ where: { actorId: f.B.user.id, action: "mfa.locked" } })).toBe(1);
  });

  it("a valid code after the lock enrols B, returns ten single-use recovery codes, and B's confirmation goes through", async () => {
    const { f } = w;
    const t1 = new Date("2026-12-01T10:16:00Z"); // the 15-minute lock is over
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t1);
    const started = await startMfaEnrolment(f.B.user.id);
    if (!started.ok) throw new Error(started.code);
    const done = await confirmMfaEnrolment(f.B.user.id, codeAt(started.secret, t1), null, "sandbox");
    if (!done.ok) throw new Error(done.code);
    expect(done.recoveryCodes).toHaveLength(10);
    recovery = done.recoveryCodes;
    expect(new Set(done.recoveryCodes).size).toBe(10);
    // Stored as hashes only.
    const stored = await db.mfaRecoveryCode.findMany({ where: { userId: f.B.user.id } });
    expect(stored).toHaveLength(10);
    expect(stored.map((r) => r.codeHash)).not.toContain(done.recoveryCodes[0]);
    expect(await db.auditLog.count({ where: { actorId: f.B.user.id, action: "mfa.enrolled" } })).toBe(1);
    expect(await startMfaEnrolment(f.B.user.id)).toEqual({ ok: false, code: "ALREADY_ENABLED" });
    vi.useRealTimers();
    expect(await confirmDeal(f.B.user.id, f.B.org.id, v1, "with-mfa", "sandbox")).toMatchObject({ ok: true, status: "AGREED" });
  });

  it("a login of a person with MFA counts only after the second step; a TOTP code and a recovery code each work once", async () => {
    const { f } = w;
    const factor = await db.mfaFactor.findUniqueOrThrow({ where: { userId: f.B.user.id } });
    const newSession = async () => (await db.session.create({ data: { userId: f.B.user.id, expiresAt: new Date(Date.now() + 3_600_000) } })).id;

    const t2 = new Date("2026-12-01T11:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t2);
    sessionCookie = await newSession();
    expect(await getSession()).toBeNull(); // password alone is not enough
    expect(await completeMfaLogin(sessionCookie, wrongCode(factor.secret, t2), "sandbox")).toEqual({ ok: false, code: "INVALID_CODE" });
    expect(await completeMfaLogin(sessionCookie, codeAt(factor.secret, t2), "sandbox")).toMatchObject({ ok: true, userId: f.B.user.id });
    expect((await getSession())?.user.id).toBe(f.B.user.id);

    // The same code again (another session, same 30 s step) is refused.
    const second = await newSession();
    expect(await completeMfaLogin(second, codeAt(factor.secret, t2), "sandbox")).toEqual({ ok: false, code: "INVALID_CODE" });

    // A recovery code works once (typed in lower case with spaces, as people do).
    const typed = recovery[0].toLowerCase().replace("-", " ");
    expect(await completeMfaLogin(second, typed, "sandbox")).toMatchObject({ ok: true });
    expect(await completeMfaLogin(await newSession(), recovery[0], "sandbox")).toEqual({ ok: false, code: "INVALID_CODE" });
    expect(await db.mfaRecoveryCode.count({ where: { userId: f.B.user.id, usedAt: null } })).toBe(9);
    expect(await db.auditLog.count({ where: { actorId: f.B.user.id, action: "mfa.recovery_used" } })).toBe(1);
  });

  it("support without MFA is refused every support action; with MFA allowed", async () => {
    const { f } = w;
    const rate = { validFrom: "2026-07-01", ratePct: "3.50", sourceUrl: "https://www.cnb.cz/" };
    await db.user.update({ where: { id: f.S.user.id }, data: { mfaEnabled: false } });
    expect(await saveRepoRate(f.S.user.id, rate, "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    await db.user.update({ where: { id: f.S.user.id }, data: { mfaEnabled: true } });
    expect(await saveRepoRate(f.S.user.id, rate, "sandbox")).toMatchObject({ ok: true });
  });

  it("support or admin without MFA gets no admin action, page, file or break-glass read; only the enrolment page", async () => {
    const { f } = w;
    const agency = await db.agency.findFirstOrThrow({ where: { organizationId: f.X0.org.id } });
    const form = new FormData();
    form.set("agencyId", agency.id);
    form.set("locale", "cs");
    form.set("ok", "true");
    const evidence = () => evidenceGET(new Request("http://x/"), { params: Promise.resolve({ locale: "cs", id: "missing" }) });
    await db.supportAccess.create({ data: { supportUserId: f.S.user.id, caseId: w.caseId, reason: "check", expiresAt: new Date(Date.now() + 3_600_000) } });

    await db.user.update({ where: { id: f.S.user.id }, data: { mfaEnabled: false } });
    sessionCookie = (await db.session.create({ data: { userId: f.S.user.id, expiresAt: new Date(Date.now() + 3_600_000) } })).id;
    await expect(vetAgencyAction(form)).rejects.toMatchObject({ digest: expect.stringContaining("/cs/admin/zabezpeceni") });
    expect((await db.agency.findUniqueOrThrow({ where: { id: agency.id } })).status).toBe("pending");
    await expect(AdminHome({ params: Promise.resolve({ locale: "cs" }) } as never)).rejects.toMatchObject({ digest: expect.stringContaining("/cs/admin/zabezpeceni") });
    expect((await evidence()).status).toBe(403);
    expect(await liveSupportCaseIds(f.S.user.id)).toEqual([]);
    await expect(AdminSecurityPage({ params: Promise.resolve({ locale: "cs" }) } as never)).resolves.toBeTruthy();

    await db.user.update({ where: { id: f.S.user.id }, data: { mfaEnabled: true } });
    await db.session.update({ where: { id: sessionCookie }, data: { mfaVerifiedAt: new Date() } });
    await vetAgencyAction(form);
    expect((await db.agency.findUniqueOrThrow({ where: { id: agency.id } })).status).toBe("approved");
    expect((await evidence()).status).toBe(404);
    expect(await liveSupportCaseIds(f.S.user.id)).toEqual([w.caseId]);
  });
});
