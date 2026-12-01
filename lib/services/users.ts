import { randomBytes } from "node:crypto";
import type { AccountType, AppEnvironment, Prisma, UserRole } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx } from "@/lib/audit";
import { sha256hex } from "@/lib/ids";
import { hashPassword } from "@/lib/auth/password";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { t } from "@/lib/i18n/t";
import type { Locale } from "@/lib/i18n/locales";
import type { EmailProvider } from "@/lib/providers/types";
import { INVITE_ROLES } from "@/lib/domain/invite-roles";

// U11: admin user management. Only a live ADMIN with a confirmed second factor (E03) may list, invite,
// change roles and (de)activate. An invite is a single-use token (only its sha256 is stored) valid 7 days;
// the invitee picks name + password (+ firm for the roles that act for a firm). Audit rows carry who,
// whom and old → new role; never the token or the password.

const INVITE_DAYS = 7;
// Roles whose account acts for a firm: the invitee names it, like on signup.
const FIRM_ROLES: UserRole[] = ["CREDITOR", "AGENCY_MEMBER", "ATTORNEY"];

type Forbidden = { ok: false; code: "FORBIDDEN" };

async function isAdmin(userId: string, client: Prisma.TransactionClient = db): Promise<boolean> {
  return (await client.user.count({ where: { id: userId, role: "ADMIN", deletedAt: null, deactivatedAt: null, mfaEnabled: true } })) > 0;
}

export type UserRow = {
  id: string;
  name: string | null;
  email: string;
  role: UserRole;
  org: string | null;
  mfaEnabled: boolean;
  lastLoginAt: Date | null;
  active: boolean;
};

export async function listUsers(adminId: string, filter: { role?: UserRole } = {}): Promise<{ ok: true; users: UserRow[] } | Forbidden> {
  if (!(await isAdmin(adminId))) return { ok: false, code: "FORBIDDEN" };
  const rows = await db.user.findMany({
    where: { deletedAt: null, ...(filter.role ? { role: filter.role } : {}) },
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true, email: true, role: true, mfaEnabled: true, lastLoginAt: true, deactivatedAt: true, memberships: { take: 1, select: { organization: { select: { legalName: true } } } } },
  });
  return {
    ok: true,
    users: rows.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      role: u.role,
      org: u.memberships[0]?.organization.legalName ?? null,
      mfaEnabled: u.mfaEnabled,
      lastLoginAt: u.lastLoginAt,
      active: u.deactivatedAt === null,
    })),
  };
}

// Writes the invite (+ audit) and hands the e-mail to the adapter. The link comes back only while the
// adapter is the sandbox outbox, so the admin can copy it; a real adapter delivers it to the invitee only.
export async function inviteUser(
  adminId: string,
  input: { email: string; role: UserRole; locale: Locale },
  environment: AppEnvironment,
  appUrl: string,
  email: EmailProvider,
): Promise<{ ok: true; inviteId: string; link: string | null } | Forbidden | { ok: false; code: "EMAIL_TAKEN" | "INVALID_ROLE" }> {
  if (!(await isAdmin(adminId))) return { ok: false, code: "FORBIDDEN" };
  if (!(INVITE_ROLES as readonly UserRole[]).includes(input.role)) return { ok: false, code: "INVALID_ROLE" };
  const address = input.email.trim().toLowerCase();
  if (await db.user.findUnique({ where: { email: address }, select: { id: true } })) return { ok: false, code: "EMAIL_TAKEN" };

  const token = randomBytes(32).toString("base64url");
  const invite = await db.$transaction(async (tx) => {
    const row = await tx.invite.create({
      data: { email: address, role: input.role, tokenHash: sha256hex(token), invitedById: adminId, expiresAt: new Date(Date.now() + INVITE_DAYS * 86_400_000) },
    });
    await auditTx(tx, { actorId: adminId, actorRole: "ADMIN", action: "user.invited", entityType: "Invite", entityId: row.id, metadata: { role: input.role }, environment });
    return row;
  });

  const link = new URL(`/${input.locale}/pozvanka/${token}`, appUrl).toString();
  const dict = await getDictionary(input.locale);
  const role = t(dict, `admin.audit.roles.${input.role}`, {}, input.locale);
  await email.send({
    to: address,
    subject: t(dict, "invite.email.subject", {}, input.locale),
    text: t(dict, "invite.email.text", { role, link, days: INVITE_DAYS }, input.locale),
    attachments: [],
    idempotencyKey: `invite:${invite.id}`,
  });
  return { ok: true, inviteId: invite.id, link: email.name === "outbox" ? link : null };
}

type InviteRefusal = { ok: false; code: "NOT_FOUND" | "USED" | "EXPIRED" };

function inviteState(invite: { usedAt: Date | null; expiresAt: Date } | null): InviteRefusal | null {
  if (!invite) return { ok: false, code: "NOT_FOUND" };
  if (invite.usedAt) return { ok: false, code: "USED" };
  if (invite.expiresAt <= new Date()) return { ok: false, code: "EXPIRED" };
  return null;
}

export async function readInvite(token: string): Promise<{ ok: true; email: string; role: UserRole; needsFirm: boolean } | InviteRefusal> {
  const invite = await db.invite.findUnique({ where: { tokenHash: sha256hex(token) } });
  const refused = inviteState(invite);
  if (refused || !invite) return refused!;
  return { ok: true, email: invite.email, role: invite.role, needsFirm: FIRM_ROLES.includes(invite.role) };
}

export type AcceptInput = {
  locale: Locale; // the invite page's language becomes the account's
  name: string;
  password: string;
  firm?: { accountType: AccountType; legalName: string; countryCode: "CZ" | "SK"; cakNumber?: string };
};

// Claims the invite under its row lock (a second click or a parallel request finds it used) and creates
// the account with the invited role, in one transaction with its audit row.
export async function acceptInvite(
  token: string,
  input: AcceptInput,
  environment: AppEnvironment,
): Promise<{ ok: true; userId: string; role: UserRole } | InviteRefusal | { ok: false; code: "INVALID_INPUT" | "EMAIL_TAKEN" }> {
  const name = input.name.trim();
  if (!name || input.password.length < 10) return { ok: false, code: "INVALID_INPUT" };
  const passwordHash = await hashPassword(input.password);
  return db.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Invite" WHERE "tokenHash" = ${sha256hex(token)} FOR UPDATE`;
    const invite = locked.length ? await tx.invite.findUnique({ where: { id: locked[0].id } }) : null;
    const refused = inviteState(invite);
    if (refused || !invite) return refused!;
    const firm = FIRM_ROLES.includes(invite.role) ? input.firm : undefined;
    if (FIRM_ROLES.includes(invite.role) && !firm?.legalName.trim()) return { ok: false, code: "INVALID_INPUT" } as const;
    const cakNumber = firm?.cakNumber?.trim();
    if (invite.role === "ATTORNEY" && !cakNumber) return { ok: false, code: "INVALID_INPUT" } as const;
    if (await tx.user.findUnique({ where: { email: invite.email }, select: { id: true } })) return { ok: false, code: "EMAIL_TAKEN" } as const;

    const user = await tx.user.create({ data: { email: invite.email, name, passwordHash, role: invite.role, locale: input.locale.toUpperCase() as Uppercase<Locale> } });
    await tx.kycVerification.create({ data: { userId: user.id, status: "NOT_STARTED", tier: "NONE" } });
    if (firm) {
      const org = await tx.organization.create({ data: { type: firm.accountType, legalName: firm.legalName.trim(), countryCode: firm.countryCode } });
      await tx.membership.create({ data: { userId: user.id, organizationId: org.id, role: "OWNER" } });
      // As on signup: an agency waits for vetting, an attorney for the ČAK check (/admin/advokati).
      if (invite.role === "AGENCY_MEMBER") await tx.agency.create({ data: { organizationId: org.id, status: "pending" } });
      if (invite.role === "ATTORNEY") await tx.attorneyProfile.create({ data: { userId: user.id, cakNumber: cakNumber!, firmName: firm.legalName.trim() } });
    }
    await tx.invite.update({ where: { id: invite.id }, data: { usedAt: new Date(), userId: user.id } });
    await auditTx(tx, { actorId: user.id, actorRole: invite.role, action: "user.invite_accepted", entityType: "User", entityId: user.id, metadata: { inviteId: invite.id, role: invite.role }, environment });
    return { ok: true, userId: user.id, role: invite.role } as const;
  });
}

type ChangeRefusal = Forbidden | { ok: false; code: "SELF" | "LAST_ADMIN" | "NOT_FOUND" | "INVALID_ROLE" };

// Role change and (de)activation share one lock: every active admin row, so two admins acting on each
// other at once cannot leave the platform without one. The acting admin is re-checked under that lock.
async function underAdminLock(
  adminId: string,
  userId: string,
  fn: (tx: Prisma.TransactionClient, target: { role: UserRole; deactivatedAt: Date | null }, lastAdmin: boolean) => Promise<{ ok: true } | ChangeRefusal>,
): Promise<{ ok: true } | ChangeRefusal> {
  if (adminId === userId) return { ok: false, code: "SELF" };
  return db.$transaction(async (tx) => {
    const admins = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "User" WHERE role = 'ADMIN' AND "deactivatedAt" IS NULL AND "deletedAt" IS NULL ORDER BY id FOR UPDATE`;
    if (!(await isAdmin(adminId, tx))) return { ok: false, code: "FORBIDDEN" } as const;
    const target = await tx.user.findFirst({ where: { id: userId, deletedAt: null }, select: { role: true, deactivatedAt: true } });
    if (!target) return { ok: false, code: "NOT_FOUND" } as const;
    const lastAdmin = target.role === "ADMIN" && target.deactivatedAt === null && admins.length <= 1;
    return fn(tx, target, lastAdmin);
  });
}

export function changeRole(adminId: string, userId: string, role: UserRole, environment: AppEnvironment): Promise<{ ok: true } | ChangeRefusal> {
  if (!(INVITE_ROLES as readonly UserRole[]).includes(role)) return Promise.resolve({ ok: false, code: "INVALID_ROLE" });
  return underAdminLock(adminId, userId, async (tx, target, lastAdmin) => {
    if (target.role === role) return { ok: true };
    if (lastAdmin) return { ok: false, code: "LAST_ADMIN" };
    await tx.user.update({ where: { id: userId }, data: { role } });
    await auditTx(tx, { actorId: adminId, actorRole: "ADMIN", action: "user.role_changed", entityType: "User", entityId: userId, metadata: { from: target.role, to: role }, environment });
    return { ok: true };
  });
}

// A deactivated person cannot log in and loses every session at once (getSession also refuses them).
export function setActive(adminId: string, userId: string, active: boolean, environment: AppEnvironment): Promise<{ ok: true } | ChangeRefusal> {
  return underAdminLock(adminId, userId, async (tx, target, lastAdmin) => {
    if ((target.deactivatedAt === null) === active) return { ok: true };
    if (!active && lastAdmin) return { ok: false, code: "LAST_ADMIN" };
    await tx.user.update({ where: { id: userId }, data: { deactivatedAt: active ? null : new Date() } });
    if (!active) await tx.session.deleteMany({ where: { userId } });
    await auditTx(tx, { actorId: adminId, actorRole: "ADMIN", action: active ? "user.reactivated" : "user.deactivated", entityType: "User", entityId: userId, metadata: { role: target.role }, environment });
    return { ok: true };
  });
}
