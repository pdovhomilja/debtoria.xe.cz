import "server-only";
import { forbidden, redirect } from "next/navigation";
import type { Agency, Organization, User, UserRole } from "@prisma/client";
import { getSession, type SessionCtx } from "./auth/session";

export function roleHome(role: UserRole, locale: string): string {
  switch (role) {
    case "AGENCY_MEMBER":
      return `/${locale}/agency`;
    case "ATTORNEY":
      return `/${locale}/attorney`;
    case "ADMIN":
    case "SUPPORT":
      return `/${locale}/admin`;
    case "CREDITOR":
    default:
      return `/${locale}/panel`;
  }
}

export async function requireUser(): Promise<SessionCtx> {
  const session = await getSession();
  if (!session) redirect("/login");
  return session;
}

export async function requireRole(...roles: UserRole[]): Promise<SessionCtx> {
  return staffMfa(await requireRoleWithoutMfa(roles));
}

// U11: admin-only pages and actions answer 403 to anyone else who is signed in.
export async function requireAdmin(): Promise<SessionCtx> {
  const session = await requireUser();
  if (session.user.role !== "ADMIN") forbidden();
  return staffMfa(session);
}

// E03: every support and admin page and action needs a confirmed second factor; until then
// the only place open to them is the enrolment page.
function staffMfa(session: SessionCtx): SessionCtx {
  if (isStaff(session.user) && !session.user.mfaEnabled) {
    redirect(`/${session.user.locale.toLowerCase()}/admin/zabezpeceni`);
  }
  return session;
}

// The admin enrolment page: support and admin, with or without a second factor yet.
export async function requireStaffForEnrolment(): Promise<SessionCtx> {
  return requireRoleWithoutMfa(["ADMIN", "SUPPORT"]);
}

async function requireRoleWithoutMfa(roles: UserRole[]): Promise<SessionCtx> {
  const session = await requireUser();
  if (!roles.includes(session.user.role)) {
    redirect(roleHome(session.user.role, session.user.locale.toLowerCase()));
  }
  return session;
}

// Support or admin with a confirmed second factor (E03), for route handlers that check the role themselves.
export function isStaffWithMfa(user: Pick<User, "role" | "mfaEnabled">): boolean {
  return isStaff(user) && user.mfaEnabled;
}

function isStaff(user: Pick<User, "role">): boolean {
  return user.role === "ADMIN" || user.role === "SUPPORT";
}

export async function requireCreditorOrg(): Promise<SessionCtx & { org: Organization }> {
  const session = await requireRole("CREDITOR");
  if (!session.membership) redirect("/login");
  return { ...session, org: session.membership.organization };
}

// Agency member reachable before approval (e.g. onboarding flow).
export async function requireAgencyMember(): Promise<SessionCtx & { agency: Agency }> {
  const session = await requireRole("AGENCY_MEMBER");
  const agency = session.membership?.organization.agency;
  if (!agency) redirect("/login");
  return { ...session, agency };
}

export async function requireAgency(): Promise<SessionCtx & { agency: Agency }> {
  const session = await requireAgencyMember();
  if (session.agency.status !== "approved") {
    redirect(`/${session.user.locale.toLowerCase()}/agency`);
  }
  return session;
}
