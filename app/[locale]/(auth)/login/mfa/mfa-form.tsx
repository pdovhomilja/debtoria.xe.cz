"use client";

import { useActionState } from "react";
import type { Dict } from "@/lib/i18n/t";
import { t } from "@/lib/i18n/t";
import { mfaLoginAction } from "@/lib/auth/actions";

export function MfaLoginForm({ dict, locale }: { dict: Dict; locale: string }) {
  const [state, action, pending] = useActionState(mfaLoginAction, undefined);
  return (
    <form action={action} className="flex max-w-md flex-col gap-4">
      <input type="hidden" name="locale" value={locale} />
      <label className="flex flex-col gap-1 text-sm">
        {t(dict, "mfa.code", {}, locale)}
        <input name="code" autoComplete="one-time-code" required className="border-b border-rule bg-transparent pb-2 font-mono outline-none focus:border-accent" />
      </label>
      {state?.error ? <p className="text-sm text-signal">{t(dict, state.error, {}, locale)}</p> : null}
      <button type="submit" disabled={pending} className="rounded-[32px] bg-accent px-6 py-3 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-60">
        {t(dict, "mfa.verify", {}, locale)}
      </button>
    </form>
  );
}
