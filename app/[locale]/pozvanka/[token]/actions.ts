"use server";

import { redirect } from "next/navigation";
import { createSession } from "@/lib/auth/session";
import { roleHome } from "@/lib/authz";
import { env } from "@/lib/env";
import { defaultLocale, isLocale } from "@/lib/i18n/locales";
import { acceptInvite } from "@/lib/services/users";

export type AcceptState = { error?: string } | undefined;

// U11: the invitee sets name + password (+ firm); the account gets the invited role and is signed in.
export async function acceptInviteAction(_prev: AcceptState, formData: FormData): Promise<AcceptState> {
  const value = String(formData.get("locale") ?? "");
  const locale = isLocale(value) ? value : defaultLocale;
  const field = (k: string) => String(formData.get(k) ?? "");
  const accountType = field("accountType") === "INDIVIDUAL" ? "INDIVIDUAL" : "COMPANY";
  const countryCode = field("countryCode") === "SK" ? "SK" : "CZ";
  const result = await acceptInvite(
    field("token"),
    { locale, name: field("name"), password: field("password"), firm: { accountType, legalName: field("legalName"), countryCode, cakNumber: field("cakNumber") } },
    env.APP_ENV,
  );
  if (!result.ok) return { error: `invite.result.${result.code}` };
  await createSession(result.userId);
  redirect(roleHome(result.role, locale));
}
