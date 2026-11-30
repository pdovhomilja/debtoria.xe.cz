"use client";

import { useActionState } from "react";
import type { Dict } from "@/lib/i18n/t";
import { t } from "@/lib/i18n/t";
import { confirmMfaAction } from "@/lib/auth/actions";

// The first code turns MFA on; the recovery codes come back once, in this response only.
export function ConfirmForm({ dict, locale }: { dict: Dict; locale: string }) {
  const [state, action, pending] = useActionState(confirmMfaAction, undefined);
  if (state?.recoveryCodes) {
    return (
      <div className="flex flex-col gap-3" role="status">
        <p className="text-sm font-medium">{t(dict, "mfa.enabled", {}, locale)}</p>
        <p className="text-sm">{t(dict, "mfa.recoveryIntro", {}, locale)}</p>
        <ul className="grid grid-cols-2 gap-1 font-mono text-sm" data-testid="mfa-recovery">
          {state.recoveryCodes.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      </div>
    );
  }
  return (
    <form action={action} className="flex flex-col gap-3">
      <input type="hidden" name="locale" value={locale} />
      <label className="flex flex-col gap-1 text-sm">
        {t(dict, "mfa.code", {}, locale)}
        <input name="code" inputMode="numeric" autoComplete="one-time-code" required className="border-b border-rule bg-transparent pb-2 font-mono outline-none focus:border-accent" />
      </label>
      {state?.error ? <p className="text-sm text-signal">{t(dict, state.error, {}, locale)}</p> : null}
      <button type="submit" disabled={pending} className="rounded-[32px] bg-accent px-6 py-3 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-60">
        {t(dict, "mfa.confirm", {}, locale)}
      </button>
    </form>
  );
}
