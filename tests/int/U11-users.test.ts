import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { outboxEmailProvider } from "@/lib/providers/fakes/outbox-email";

// U11: admin user management. Seams: the users service (invite, accept, role, deactivate), loginCore,
// the admin pages rendered with a real Session row (cookie mocked) and their server actions.
// The e-mail adapter is the DB outbox (sandbox), so the invite link is read from the service's answer.
// next.config sets experimental.authInterrupts; next build passes it to forbidden() through this variable.
vi.stubEnv("__NEXT_EXPERIMENTAL_AUTH_INTERRUPTS", "true");
vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", async () => ({ env: (await import("./channel-setup")).appEnv }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
let sessionCookie: string | undefined;
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "session" && sessionCookie ? { value: sessionCookie } : undefined),
    set: (name: string, value: string) => void (name === "session" && (sessionCookie = value)),
    delete: () => void (sessionCookie = undefined),
  }),
}));

const users = await import("@/lib/services/users");
const { loginCore } = await import("@/lib/auth/core");
const { getSession } = await import("@/lib/auth/session");
const { default: UsersPage } = await import("@/app/[locale]/admin/uzivatele/page");
const { default: AdminPage } = await import("@/app/[locale]/admin/page");
const actions = await import("@/app/[locale]/admin/uzivatele/actions");
const { default: InvitePage } = await import("@/app/[locale]/pozvanka/[token]/page");
const { acceptInviteAction } = await import("@/app/[locale]/pozvanka/[token]/actions");
const { expectHuman, text } = await import("./human-text");
const { renderToStaticMarkup } = await import("react-dom/server");
const APP = "https://debtoria.test";
const tokenOf = (link: string) => link.split("/pozvanka/")[1];

let adminId: string;

const PASSWORD = randomUUID();
const OTHER_PASSWORD = randomUUID();
async function signedUp(email: string, role: "CREDITOR" | "SUPPORT") {
  const { hashPassword } = await import("@/lib/auth/password");
  return (await db.user.create({ data: { email, role, passwordHash: await hashPassword(PASSWORD, 4) } })).id;
}

async function signIn(userId: string) {
  sessionCookie = (await db.session.create({ data: { userId, expiresAt: new Date(Date.now() + 600_000), mfaVerifiedAt: new Date() } })).id;
}
const props = (locale: string, searchParams: Record<string, string> = {}) => ({ params: Promise.resolve({ locale }), searchParams: Promise.resolve(searchParams) }) as never;
const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

async function admin(email: string, mfaEnabled = true) {
  return (await db.user.create({ data: { email, role: "ADMIN", mfaEnabled } })).id;
}

beforeEach(async () => {
  await db.$executeRawUnsafe(`TRUNCATE "Invite", "Session", "Membership", "KycVerification", "AttorneyProfile", "Agency", "Organization", "AuditLog", "OutboxEmail", "User" CASCADE`);
  adminId = await admin("admin@u11.test");
  sessionCookie = undefined;
});

describe("U11 admin user management", () => {
  it("admin invites SUPPORT → e-mail with the link → invitee sets name + password → account with SUPPORT", async () => {
    const invited = await users.inviteUser(adminId, { email: "help@u11.test", role: "SUPPORT", locale: "cs" }, "sandbox", APP, outboxEmailProvider);
    if (!invited.ok) throw new Error(invited.code);
    expect(invited.link).toMatch(new RegExp(`^${APP}/cs/pozvanka/[A-Za-z0-9_-]{40,}$`));
    const mail = await db.outboxEmail.findFirstOrThrow({ where: { to: "help@u11.test" } });
    expect(mail.text).toContain(invited.link!);

    const token = tokenOf(invited.link!);
    expect(await users.readInvite(token)).toMatchObject({ ok: true, email: "help@u11.test", role: "SUPPORT", needsFirm: false });
    const accepted = await users.acceptInvite(token, { locale: "cs", name: "Hana Pomocná", password: PASSWORD }, "sandbox");
    expect(accepted).toMatchObject({ ok: true, role: "SUPPORT" });
    const user = await db.user.findUniqueOrThrow({ where: { email: "help@u11.test" } });
    expect(user).toMatchObject({ role: "SUPPORT", name: "Hana Pomocná", deactivatedAt: null });
    expect(user.passwordHash).toBeTruthy();
  });

  it("a used token and an expired token are refused", async () => {
    const invited = await users.inviteUser(adminId, { email: "once@u11.test", role: "CREDITOR", locale: "en" }, "sandbox", APP, outboxEmailProvider);
    if (!invited.ok) throw new Error(invited.code);
    const token = tokenOf(invited.link!);
    const firm = { accountType: "COMPANY" as const, legalName: "Once s.r.o.", countryCode: "CZ" as const };
    expect(await users.acceptInvite(token, { locale: "cs", name: "Ona", password: PASSWORD, firm }, "sandbox")).toMatchObject({ ok: true, role: "CREDITOR" });
    expect(await users.readInvite(token)).toEqual({ ok: false, code: "USED" });
    expect(await users.acceptInvite(token, { locale: "cs", name: "Ona 2", password: OTHER_PASSWORD, firm }, "sandbox")).toEqual({ ok: false, code: "USED" });
    expect(await db.user.count({ where: { email: "once@u11.test" } })).toBe(1);
    const org = await db.membership.findFirstOrThrow({ where: { user: { email: "once@u11.test" } }, select: { role: true, organization: { select: { legalName: true } } } });
    expect(org).toEqual({ role: "OWNER", organization: { legalName: "Once s.r.o." } });

    const late = await users.inviteUser(adminId, { email: "late@u11.test", role: "SUPPORT", locale: "cs" }, "sandbox", APP, outboxEmailProvider);
    if (!late.ok) throw new Error(late.code);
    await db.invite.update({ where: { id: late.inviteId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await users.readInvite(tokenOf(late.link!))).toEqual({ ok: false, code: "EXPIRED" });
    expect(await users.acceptInvite(tokenOf(late.link!), { locale: "cs", name: "Pozdě", password: PASSWORD }, "sandbox")).toEqual({ ok: false, code: "EXPIRED" });
    expect(await db.user.count({ where: { email: "late@u11.test" } })).toBe(0);
    expect(await users.readInvite("not-a-token")).toEqual({ ok: false, code: "NOT_FOUND" });
  });

  it("the invite expires 7 days after it is sent", async () => {
    const invited = await users.inviteUser(adminId, { email: "week@u11.test", role: "SUPPORT", locale: "cs" }, "sandbox", APP, outboxEmailProvider);
    if (!invited.ok) throw new Error(invited.code);
    const { expiresAt, createdAt } = await db.invite.findUniqueOrThrow({ where: { id: invited.inviteId } });
    expect(Math.round((expiresAt.getTime() - createdAt.getTime()) / 3_600_000)).toBe(7 * 24);
  });

  it("a real e-mail adapter gets the link, the admin does not", async () => {
    const sent: string[] = [];
    const smtp = { name: "smtp", send: async (m: { text: string }) => (sent.push(m.text), { providerRef: "m1" }) };
    const invited = await users.inviteUser(adminId, { email: "real@u11.test", role: "SUPPORT", locale: "cs" }, "sandbox", APP, smtp);
    expect(invited).toMatchObject({ ok: true, link: null });
    expect(sent[0]).toMatch(/\/cs\/pozvanka\//);
  });

  it("role change and deactivation take effect on the next request; reactivation lets the person back in", async () => {
    const id = await signedUp("worker@u11.test", "CREDITOR");
    sessionCookie = (await db.session.create({ data: { userId: id, expiresAt: new Date(Date.now() + 600_000) } })).id;
    expect((await getSession())?.user.role).toBe("CREDITOR");

    expect(await users.changeRole(adminId, id, "SUPPORT", "sandbox")).toEqual({ ok: true });
    expect((await getSession())?.user.role).toBe("SUPPORT");

    expect(await users.setActive(adminId, id, false, "sandbox")).toEqual({ ok: true });
    expect(await getSession()).toBeNull();
    expect(await loginCore({ email: "worker@u11.test", password: PASSWORD })).toEqual({ ok: false, error: "auth.deactivated" });

    expect(await users.setActive(adminId, id, true, "sandbox")).toEqual({ ok: true });
    expect(await loginCore({ email: "worker@u11.test", password: PASSWORD })).toMatchObject({ ok: true, role: "SUPPORT" });
    expect((await db.user.findUniqueOrThrow({ where: { id } })).lastLoginAt).not.toBeNull();
  });

  it("an admin cannot demote or deactivate themselves or the last active admin", async () => {
    expect(await users.changeRole(adminId, adminId, "SUPPORT", "sandbox")).toEqual({ ok: false, code: "SELF" });
    expect(await users.setActive(adminId, adminId, false, "sandbox")).toEqual({ ok: false, code: "SELF" });

    const second = await admin("second@u11.test");
    // Two admins: one may demote the other, then the remaining one is the last.
    expect(await users.changeRole(adminId, second, "SUPPORT", "sandbox")).toEqual({ ok: true });
    await db.user.update({ where: { id: second }, data: { role: "ADMIN" } });
    // Each deactivates the other at the same time: one wins, one admin stays. A temporary slow-update
    // trigger lets both transactions read before either writes (without the lock both would win).
    await db.$executeRawUnsafe(`CREATE FUNCTION u11_slow() RETURNS trigger AS $$ BEGIN PERFORM pg_sleep(0.3); RETURN NEW; END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(`CREATE TRIGGER u11_slow BEFORE UPDATE ON "User" FOR EACH ROW EXECUTE FUNCTION u11_slow()`);
    let both: Awaited<ReturnType<typeof users.setActive>>[];
    try {
      both = await Promise.all([users.setActive(adminId, second, false, "sandbox"), users.setActive(second, adminId, false, "sandbox")]);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER u11_slow ON "User"`);
      await db.$executeRawUnsafe(`DROP FUNCTION u11_slow()`);
    }
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(await db.user.count({ where: { role: "ADMIN", deactivatedAt: null } })).toBe(1);

    // The deactivated one cannot act any more; the one left cannot demote or deactivate itself.
    const loser = both[0].ok ? second : adminId;
    const winner = loser === adminId ? second : adminId;
    expect(await users.changeRole(loser, winner, "SUPPORT", "sandbox")).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await users.changeRole(winner, winner, "SUPPORT", "sandbox")).toEqual({ ok: false, code: "SELF" });
  });

  it("non-admin gets 403 on the page and on every action; nothing changes", async () => {
    const support = (await db.user.create({ data: { email: "s@u11.test", role: "SUPPORT", mfaEnabled: true } })).id;
    const creditor = await signedUp("c@u11.test", "CREDITOR");
    for (const who of [support, creditor]) {
      await signIn(who);
      await expect(UsersPage(props("cs"))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;403" });
      await expect(actions.inviteAction(undefined, form({ locale: "cs", email: "x@u11.test", role: "ADMIN" }))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;403" });
      await expect(actions.changeRoleAction(form({ locale: "cs", userId: adminId, role: "SUPPORT" }))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;403" });
      await expect(actions.setActiveAction(form({ locale: "cs", userId: adminId, active: "false" }))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;403" });
    }
    expect(await db.invite.count()).toBe(0);
    expect(await db.user.findUniqueOrThrow({ where: { id: adminId } })).toMatchObject({ role: "ADMIN", deactivatedAt: null });
    // The service refuses on its own too.
    expect(await users.listUsers(support)).toEqual({ ok: false, code: "FORBIDDEN" });
    expect(await users.inviteUser(support, { email: "x@u11.test", role: "ADMIN", locale: "cs" }, "sandbox", APP, outboxEmailProvider)).toEqual({ ok: false, code: "FORBIDDEN" });
  });

  it("ADMIN and SUPPORT without MFA are sent to the 2FA setup from /admin and /admin/uzivatele", async () => {
    const noMfa = await admin("nomfa@u11.test", false);
    const supportNoMfa = (await db.user.create({ data: { email: "snomfa@u11.test", role: "SUPPORT", locale: "CS" } })).id;
    for (const who of [noMfa, supportNoMfa]) {
      await signIn(who);
      await expect(AdminPage(props("cs"))).rejects.toMatchObject({ digest: expect.stringContaining("/admin/zabezpeceni") });
    }
    await signIn(noMfa);
    await expect(UsersPage(props("cs"))).rejects.toMatchObject({ digest: expect.stringContaining("/admin/zabezpeceni") });
    expect(await users.listUsers(noMfa)).toEqual({ ok: false, code: "FORBIDDEN" });
  });

  it.each(["cs", "en"])("%s: the users page lists people in human words, filters by role and shows the sandbox link once", async (locale) => {
    await signedUp("c@u11.test", "CREDITOR");
    await db.user.update({ where: { email: "c@u11.test" }, data: { name: "Cyril Věřitel", lastLoginAt: new Date("2026-11-30T10:00:00Z") } });
    await signIn(adminId);
    const html = renderToStaticMarkup(await UsersPage(props(locale)));
    expectHuman(html, `users page (${locale})`);
    expect(html).toContain("Cyril Věřitel");
    expect(html).toMatch(/data-user-email="admin@u11.test"/);
    expect(text(html)).toContain(locale === "cs" ? "Věřitel" : "Creditor");
    const filtered = renderToStaticMarkup(await UsersPage(props(locale, { role: "ADMIN" })));
    expect(filtered).toMatch(/data-user-email="admin@u11.test"/);
    expect(filtered).not.toMatch(/data-user-email="c@u11.test"/);

    const invited = await actions.inviteAction(undefined, form({ locale, email: "new@u11.test", role: "SUPPORT" }));
    expect(invited?.link).toMatch(new RegExp(`/${locale}/pozvanka/`));
    for (const code of ["SELF", "LAST_ADMIN", "FORBIDDEN"]) expectHuman(renderToStaticMarkup(await UsersPage(props(locale, { result: code }))), `result ${code}`);
  });

  it("the invite page: invitee sets name, password and firm; the account gets the role and is signed in; refusals read as sentences", async () => {
    const invited = await users.inviteUser(adminId, { email: "agency@u11.test", role: "AGENCY_MEMBER", locale: "cs" }, "sandbox", APP, outboxEmailProvider);
    if (!invited.ok) throw new Error(invited.code);
    const token = tokenOf(invited.link!);
    const page = renderToStaticMarkup(await InvitePage({ params: Promise.resolve({ locale: "cs", token }) } as never));
    expectHuman(page, "invite page");
    expect(page).toContain('name="legalName"');
    await expect(acceptInviteAction(undefined, form({ locale: "cs", token, name: "Agáta", password: PASSWORD, accountType: "COMPANY", legalName: "Inkaso U11 s.r.o.", countryCode: "CZ" }))).rejects.toMatchObject({ digest: expect.stringContaining("/cs/agency") });
    expect((await getSession())?.user).toMatchObject({ email: "agency@u11.test", role: "AGENCY_MEMBER", locale: "CS" });
    for (const locale of ["cs", "en"]) {
      const used = renderToStaticMarkup(await InvitePage({ params: Promise.resolve({ locale, token }) } as never));
      expectHuman(used, `used invite (${locale})`);
      expect(used).not.toContain('name="password"');
    }
  });

  it("every action writes an audit row (who, whom, old → new role) without the token or the password", async () => {
    const invited = await users.inviteUser(adminId, { email: "audit@u11.test", role: "SUPPORT", locale: "cs" }, "sandbox", APP, outboxEmailProvider);
    if (!invited.ok) throw new Error(invited.code);
    const token = tokenOf(invited.link!);
    const accepted = await users.acceptInvite(token, { locale: "cs", name: "Auditka", password: PASSWORD }, "sandbox");
    if (!accepted.ok) throw new Error(accepted.code);
    await users.changeRole(adminId, accepted.userId, "CREDITOR", "sandbox");
    await users.setActive(adminId, accepted.userId, false, "sandbox");
    await users.setActive(adminId, accepted.userId, true, "sandbox");

    const rows = await db.auditLog.findMany({ where: { action: { startsWith: "user." } }, orderBy: { createdAt: "asc" } });
    expect(rows.map((r) => [r.action, r.actorId, r.entityId])).toEqual([
      ["user.invited", adminId, invited.inviteId],
      ["user.invite_accepted", accepted.userId, accepted.userId],
      ["user.role_changed", adminId, accepted.userId],
      ["user.deactivated", adminId, accepted.userId],
      ["user.reactivated", adminId, accepted.userId],
    ]);
    expect(rows[2].metadata).toEqual({ from: "SUPPORT", to: "CREDITOR" });
    const dump = JSON.stringify(rows);
    const hash = (await db.user.findUniqueOrThrow({ where: { id: accepted.userId } })).passwordHash!;
    for (const secret of [token, PASSWORD, hash, (await db.invite.findUniqueOrThrow({ where: { id: invited.inviteId } })).tokenHash]) expect(dump).not.toContain(secret);
  });
});
