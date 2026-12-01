"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import type { UserRole } from "@prisma/client";
import { requireAdmin } from "@/lib/authz";
import { env } from "@/lib/env";
import { defaultLocale, isLocale, type Locale } from "@/lib/i18n/locales";
import { emailProvider } from "@/lib/providers";
import { changeRole, inviteUser, setActive } from "@/lib/services/users";

// U11 /admin/uzivatele: admin only (403 for anyone else signed in); the service re-checks the admin.
export type InviteState = { link?: string | null; sent?: boolean; error?: string } | undefined;

const localeOf = (formData: FormData): Locale => {
  const value = String(formData.get("locale") ?? "");
  return isLocale(value) ? value : defaultLocale;
};

export async function inviteAction(_prev: InviteState, formData: FormData): Promise<InviteState> {
  const { user } = await requireAdmin();
  const locale = localeOf(formData);
  const email = z.string().email().safeParse(String(formData.get("email") ?? "").trim());
  if (!email.success) return { error: "admin.users.result.INVALID_EMAIL" };
  const result = await inviteUser(user.id, { email: email.data, role: String(formData.get("role")) as UserRole, locale }, env.APP_ENV, env.APP_URL, emailProvider());
  if (!result.ok) return { error: `admin.users.result.${result.code}` };
  revalidatePath(`/${locale}/admin/uzivatele`);
  return { sent: true, link: result.link };
}

export async function changeRoleAction(formData: FormData): Promise<void> {
  const { user } = await requireAdmin();
  const locale = localeOf(formData);
  const result = await changeRole(user.id, String(formData.get("userId") ?? ""), String(formData.get("role")) as UserRole, env.APP_ENV);
  redirect(`/${locale}/admin/uzivatele?result=${result.ok ? "OK" : result.code}`);
}

export async function setActiveAction(formData: FormData): Promise<void> {
  const { user } = await requireAdmin();
  const locale = localeOf(formData);
  const result = await setActive(user.id, String(formData.get("userId") ?? ""), formData.get("active") === "true", env.APP_ENV);
  redirect(`/${locale}/admin/uzivatele?result=${result.ok ? "OK" : result.code}`);
}
