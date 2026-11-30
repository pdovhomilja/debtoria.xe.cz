"use server";

import { redirect } from "next/navigation";
import { z } from "zod";
import type { UserRole } from "@prisma/client";
import { defaultLocale, isLocale, type Locale } from "@/lib/i18n/locales";
import { audit } from "@/lib/audit";
import { env } from "@/lib/env";
import { createSession, currentSessionId, destroySession, getSession } from "./session";
import { loginCore, signupCore } from "./core";
import { completeMfaLogin, confirmMfaEnrolment, startMfaEnrolment } from "./mfa";

export type AuthFormState = { error?: string } | undefined;

function roleHome(role: UserRole, locale: string): string {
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

function parseLocale(value: FormDataEntryValue | null): Locale {
  return typeof value === "string" && isLocale(value) ? value : defaultLocale;
}

const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(10),
  accountType: z.enum(["COMPANY", "INDIVIDUAL"]),
  legalName: z.string().min(1),
  countryCode: z.enum(["CZ", "SK"]),
});

export async function signupAction(
  _prev: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const locale = parseLocale(formData.get("locale"));

  const parsed = signupSchema.safeParse({
    email: formData.get("email"),
    password: formData.get("password"),
    accountType: formData.get("accountType"),
    legalName: formData.get("legalName"),
    countryCode: formData.get("countryCode"),
  });
  if (!parsed.success) return { error: "auth.invalidInput" };

  const result = await signupCore({
    ...parsed.data,
    locale,
    asAgency: formData.get("asAgency") === "on",
    cakNumber: String(formData.get("cakNumber") ?? ""),
  });
  if (!result.ok) return { error: result.error };

  await createSession(result.userId);
  redirect(roleHome(result.role, locale));
}

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export async function loginAction(
  _prev: AuthFormState,
  formData: FormData,
): Promise<AuthFormState> {
  const locale = parseLocale(formData.get("locale"));

  const parsed = loginSchema.safeParse({
    email: formData.get("email"),
    password: formData.get("password"),
  });
  if (!parsed.success) return { error: "auth.invalidInput" };

  const result = await loginCore(parsed.data);
  if (!result.ok) return { error: result.error };

  await createSession(result.userId);
  // E03: with MFA the session counts only after the code (getSession returns null until then).
  redirect(result.mfa ? `/${locale}/login/mfa` : roleHome(result.role, locale));
}

// E03 second login step: a TOTP code or a recovery code.
export async function mfaLoginAction(_prev: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const locale = parseLocale(formData.get("locale"));
  const sessionId = await currentSessionId();
  if (!sessionId) redirect(`/${locale}/login`);
  const result = await completeMfaLogin(sessionId, String(formData.get("code") ?? ""), env.APP_ENV);
  if (!result.ok) {
    if (result.code === "NOT_FOUND") redirect(`/${locale}/login`);
    return { error: `mfa.result.${result.code}` };
  }
  redirect(roleHome(result.role, locale));
}

// E03 enrolment (Zabezpečení): any signed-in person; the page reads the unconfirmed secret back.
export async function startMfaAction(formData: FormData): Promise<void> {
  const locale = parseLocale(formData.get("locale"));
  const back = String(formData.get("back") ?? "");
  const session = await getSession();
  if (!session) redirect(`/${locale}/login`);
  await startMfaEnrolment(session.user.id);
  redirect(back.startsWith(`/${locale}/`) ? back : `/${locale}`);
}

export type MfaConfirmState = { error?: string; recoveryCodes?: string[] } | undefined;

export async function confirmMfaAction(_prev: MfaConfirmState, formData: FormData): Promise<MfaConfirmState> {
  const locale = parseLocale(formData.get("locale"));
  const session = await getSession();
  if (!session) redirect(`/${locale}/login`);
  const result = await confirmMfaEnrolment(session.user.id, String(formData.get("code") ?? ""), session.sessionId, env.APP_ENV);
  return result.ok ? { recoveryCodes: result.recoveryCodes } : { error: `mfa.result.${result.code}` };
}

export async function logoutAction(formData: FormData): Promise<void> {
  const locale = parseLocale(formData.get("locale"));
  const session = await getSession();
  await destroySession();

  if (session) {
    await audit({
      actorId: session.user.id,
      actorRole: session.user.role,
      action: "user.logout",
      entityType: "User",
      entityId: session.user.id,
    });
  }

  redirect(`/${locale}`);
}
