import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDate } from "@/lib/i18n/format";
import { requireRole } from "@/lib/authz";
import { moderationQueue } from "@/lib/services/channels";
import { Badge, Table } from "@/components/ui";
import { moderateMessageAction } from "./actions";

const PRIMARY =
  "inline-flex items-center gap-3 rounded-[32px] bg-accent px-4 py-1.5 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover";
const DANGER =
  "inline-flex items-center gap-3 rounded-[32px] border border-signal px-4 py-1.5 text-[13px] text-signal transition-colors hover:bg-signal hover:text-white";

// Support's queue of free-text messages and files after U1 (A12). Contact-looking messages come
// first; support approves (delivered) or rejects (never delivered) each one.
export default async function AdminModerationPage({ params }: PageProps<"/[locale]/admin/moderace">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const { user } = await requireRole("ADMIN", "SUPPORT");
  const dict = await getDictionary(locale);
  const queue = await moderationQueue(user.id);
  if (!queue.ok) notFound();
  const tr = (key: string) => t(dict, `admin.moderation.${key}`, {}, locale);

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("title")}.</h1>
      <p className="max-w-2xl text-sm text-ink/70">{tr("intro")}</p>
      {queue.messages.length === 0 ? (
        <p className="text-ink/70">{tr("empty")}</p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <thead>
              <tr>
                <th>{tr("message")}</th>
                <th>{tr("attachment")}</th>
                <th>{tr("received")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {queue.messages.map((m) => (
                <tr key={m.id} data-message-id={m.id}>
                  <td className="max-w-xl">
                    {m.flagged ? <Badge tone="danger">{tr("flagged")}</Badge> : null}
                    <p className="whitespace-pre-wrap">{m.body ?? "—"}</p>
                  </td>
                  <td>
                    {m.attachmentDocVersionId ? (
                      <a href={`/${locale}/admin/moderace/${m.id}/priloha`} target="_blank" rel="noreferrer" className="underline hover:text-accent">
                        {tr("open")}
                      </a>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="font-mono">{fmtDate(m.createdAt, locale)}</td>
                  <td>
                    <form action={moderateMessageAction} className="flex gap-2">
                      <input type="hidden" name="id" value={m.id} />
                      <input type="hidden" name="locale" value={locale} />
                      <button type="submit" name="decision" value="APPROVED" className={PRIMARY}>
                        {tr("approve")}
                      </button>
                      <button type="submit" name="decision" value="REJECTED" className={DANGER}>
                        {tr("reject")}
                      </button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </div>
  );
}
