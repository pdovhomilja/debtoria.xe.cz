"use client";

import { useActionState } from "react";
import type { Dict } from "@/lib/i18n/t";
import { t } from "@/lib/i18n/t";
import { acceptInviteAction } from "./actions";

const INPUT = "mt-1 w-full border-b border-rule bg-transparent pb-2 outline-none focus:border-accent";

export function InviteAcceptForm({ dict, locale, token, needsFirm, attorney }: { dict: Dict; locale: string; token: string; needsFirm: boolean; attorney: boolean }) {
  const [state, action, pending] = useActionState(acceptInviteAction, undefined);
  const tr = (k: string) => t(dict, k, {}, locale);
  return (
    <form action={action} className="flex max-w-lg flex-col gap-5">
      <input type="hidden" name="locale" value={locale} />
      <input type="hidden" name="token" value={token} />
      <label className="text-[11px] uppercase tracking-[0.14em]">
        {tr("invite.name")}
        <input type="text" name="name" required className={INPUT} />
      </label>
      <label className="text-[11px] uppercase tracking-[0.14em]">
        {tr("auth.password")}
        <input type="password" name="password" required minLength={10} className={INPUT} />
      </label>
      {needsFirm ? (
        <>
          <label className="text-[11px] uppercase tracking-[0.14em]">
            {tr("auth.accountType")}
            <select name="accountType" defaultValue="COMPANY" className={INPUT}>
              <option value="COMPANY">{tr("auth.company")}</option>
              <option value="INDIVIDUAL">{tr("auth.individual")}</option>
            </select>
          </label>
          <label className="text-[11px] uppercase tracking-[0.14em]">
            {tr("invite.firm")}
            <input type="text" name="legalName" required className={INPUT} />
          </label>
          <label className="text-[11px] uppercase tracking-[0.14em]">
            {tr("auth.country")}
            <select name="countryCode" defaultValue="CZ" className={INPUT}>
              <option value="CZ">{tr("invite.country.CZ")}</option>
              <option value="SK">{tr("invite.country.SK")}</option>
            </select>
          </label>
        </>
      ) : null}
      {attorney ? (
        <label className="text-[11px] uppercase tracking-[0.14em]">
          {tr("auth.cakNumber")}
          <input type="text" name="cakNumber" required className={INPUT} />
        </label>
      ) : null}
      {state?.error ? <p className="text-sm text-signal">{tr(state.error)}</p> : null}
      <button type="submit" disabled={pending} className="flex items-center justify-between rounded-[32px] bg-accent px-6 py-3 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-60">
        <span>{tr("invite.submit")}</span>
        <span aria-hidden>→</span>
      </button>
    </form>
  );
}
