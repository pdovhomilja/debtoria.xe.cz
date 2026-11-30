import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDate } from "@/lib/i18n/format";
import { requireRole } from "@/lib/authz";
import { listOutbox, type OutboxAttachment } from "@/lib/services/dispatch";
import { Table } from "@/components/ui";

// The sandbox e-mail outbox (B09, spec §8): what PROVIDER_EMAIL=outbox "sent" instead of SMTP.
export default async function AdminOutboxPage({ params }: PageProps<"/[locale]/admin/outbox">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  await requireRole("ADMIN", "SUPPORT");
  const dict = await getDictionary(locale);
  const tr = (key: string) => t(dict, `admin.outbox.${key}`, {}, locale);
  const rows = await listOutbox();

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("title")}.</h1>
      <p className="max-w-2xl text-sm text-ink/70">{tr("intro")}</p>
      {rows.length === 0 ? (
        <p className="text-ink/70">{tr("empty")}</p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <thead>
              <tr>
                <th>{tr("createdAt")}</th>
                <th>{tr("to")}</th>
                <th>{tr("message")}</th>
                <th>{tr("attachments")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="font-mono">{fmtDate(r.createdAt, locale)}</td>
                  <td>{r.to}</td>
                  <td>
                    <strong>{r.subject}</strong>
                    <p className="whitespace-pre-line text-sm text-ink/70">{r.text}</p>
                  </td>
                  <td>
                    {(r.attachments as OutboxAttachment[]).map((a) => (
                      <p key={a.sha256} className="text-sm">
                        {a.filename} ({a.size} B)
                        <br />
                        <span className="break-all font-mono text-xs">{a.sha256}</span>
                      </p>
                    ))}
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
