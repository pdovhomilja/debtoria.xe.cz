"use client";

import { useActionState } from "react";
import type { Dict } from "@/lib/i18n/t";
import { t } from "@/lib/i18n/t";
import { INVITE_ROLES } from "@/lib/domain/invite-roles";
import { inviteAction } from "./actions";

// U11: the admin's invite form. While e-mail is the sandbox outbox, the link comes back here to copy.
export function InviteForm({ dict, locale }: { dict: Dict; locale: string }) {
  const [state, action, pending] = useActionState(inviteAction, undefined);
  const tr = (k: string) => t(dict, `admin.users.${k}`, {}, locale);
  return (
    <form action={action} className="flex flex-col gap-4 border border-rule p-6">
      <input type="hidden" name="locale" value={locale} />
      <h2 className="font-display text-xl font-medium">{tr("inviteTitle")}</h2>
      <div className="flex flex-wrap items-end gap-4">
        <label className="flex flex-col gap-1 text-[13px]">
          {tr("email")}
          <input type="email" name="email" required className="min-w-64 border-b border-rule bg-transparent pb-1 outline-none focus:border-accent" />
        </label>
        <label className="flex flex-col gap-1 text-[13px]">
          {tr("role")}
          <select name="role" defaultValue="CREDITOR" className="border-b border-rule bg-transparent pb-1 outline-none focus:border-accent">
            {INVITE_ROLES.map((r) => (
              <option key={r} value={r}>
                {t(dict, `admin.audit.roles.${r}`, {}, locale)}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" disabled={pending} className="rounded-[32px] bg-accent px-5 py-2 text-[13px] font-medium text-white hover:bg-accent-hover disabled:opacity-60">
          {tr("invite")}
        </button>
      </div>
      {state?.error ? <p className="text-sm text-signal">{t(dict, state.error, {}, locale)}</p> : null}
      {state?.sent ? <p className="text-sm">{tr("sent")}</p> : null}
      {state?.link ? (
        <p className="flex flex-col gap-1 text-sm">
          <span>{tr("sandboxLink")}</span>
          <input readOnly value={state.link} data-invite-link className="w-full border border-rule bg-paper px-2 py-1 font-mono text-[12px]" onFocus={(e) => e.currentTarget.select()} />
        </p>
      ) : null}
    </form>
  );
}
