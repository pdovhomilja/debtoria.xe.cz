import Link from "next/link";
import { notFound } from "next/navigation";
import type { UserRole } from "@prisma/client";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDateTime } from "@/lib/i18n/format";
import { requireAdmin } from "@/lib/authz";
import { INVITE_ROLES } from "@/lib/domain/invite-roles";
import { listUsers } from "@/lib/services/users";
import { Badge, Table } from "@/components/ui";
import { changeRoleAction, setActiveAction } from "./actions";
import { InviteForm } from "./invite-form";

const RESULTS = ["OK", "SELF", "LAST_ADMIN", "FORBIDDEN", "NOT_FOUND", "INVALID_ROLE"];
const BUTTON = "rounded-[32px] border border-ink px-3 py-1 text-[12px] transition-colors hover:bg-ink hover:text-paper";
const DANGER = "rounded-[32px] border border-signal px-3 py-1 text-[12px] text-signal transition-colors hover:bg-signal hover:text-white";

// U11: every account with its role, firm, second factor, last login and state; invite, change role,
// deactivate and reactivate. ADMIN only; the service refuses self-demotion and removing the last admin.
export default async function AdminUsersPage({ params, searchParams }: PageProps<"/[locale]/admin/uzivatele">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const { user } = await requireAdmin();
  const { role, result } = (await searchParams) as { role?: string; result?: string };
  const filter = (INVITE_ROLES as readonly string[]).includes(role ?? "") ? (role as UserRole) : undefined;
  const dict = await getDictionary(locale);
  const tr = (k: string) => t(dict, `admin.users.${k}`, {}, locale);
  const roleLabel = (r: string) => t(dict, `admin.audit.roles.${r}`, {}, locale);
  const listed = await listUsers(user.id, { role: filter });
  const rows = listed.ok ? listed.users : [];
  const base = `/${locale}/admin/uzivatele`;

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("title")}.</h1>
      <p className="max-w-2xl text-sm text-ink/70">{tr("intro")}</p>
      {result && RESULTS.includes(result) ? (
        <p className={result === "OK" ? "text-sm" : "text-sm text-signal"} data-result={result}>
          {t(dict, `admin.users.result.${result}`, {}, locale)}
        </p>
      ) : null}
      <InviteForm dict={dict} locale={locale} />
      <nav className="flex flex-wrap gap-3 text-[13px]">
        <span className="text-ink/70">{tr("filter")}:</span>
        <Link href={base} className={filter ? "hover:text-accent" : "font-medium underline"}>
          {tr("all")}
        </Link>
        {INVITE_ROLES.map((r) => (
          <Link key={r} href={`${base}?role=${r}`} className={filter === r ? "font-medium underline" : "hover:text-accent"}>
            {roleLabel(r)}
          </Link>
        ))}
      </nav>
      <div className="overflow-x-auto">
        <Table>
          <thead>
            <tr>
              <th>{tr("name")}</th>
              <th>{tr("email")}</th>
              <th>{tr("role")}</th>
              <th>{tr("org")}</th>
              <th>{tr("mfa")}</th>
              <th>{tr("lastLogin")}</th>
              <th>{tr("state")}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((u) => (
              <tr key={u.id} data-user-email={u.email}>
                <td>{u.name ?? "—"}</td>
                <td>{u.email}</td>
                <td>{roleLabel(u.role)}</td>
                <td>{u.org ?? "—"}</td>
                <td>{u.mfaEnabled ? tr("mfaOn") : tr("mfaOff")}</td>
                <td className="font-mono">{u.lastLoginAt ? fmtDateTime(u.lastLoginAt, locale) : "—"}</td>
                <td>
                  <Badge tone={u.active ? "success" : "danger"}>{u.active ? tr("active") : tr("inactive")}</Badge>
                </td>
                <td>
                  {u.id === user.id ? null : (
                    <div className="flex flex-wrap gap-2">
                      <form action={changeRoleAction} className="flex gap-2">
                        <input type="hidden" name="locale" value={locale} />
                        <input type="hidden" name="userId" value={u.id} />
                        <select name="role" defaultValue={u.role} aria-label={tr("role")} className="border-b border-rule bg-transparent text-[12px]">
                          {INVITE_ROLES.map((r) => (
                            <option key={r} value={r}>
                              {roleLabel(r)}
                            </option>
                          ))}
                        </select>
                        <button type="submit" className={BUTTON}>
                          {tr("changeRole")}
                        </button>
                      </form>
                      <form action={setActiveAction}>
                        <input type="hidden" name="locale" value={locale} />
                        <input type="hidden" name="userId" value={u.id} />
                        <input type="hidden" name="active" value={u.active ? "false" : "true"} />
                        <button type="submit" className={u.active ? DANGER : BUTTON}>
                          {u.active ? tr("deactivate") : tr("reactivate")}
                        </button>
                      </form>
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
    </div>
  );
}
