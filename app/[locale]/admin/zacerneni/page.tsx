import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDate } from "@/lib/i18n/format";
import { requireRole } from "@/lib/authz";
import { redactionQueue } from "@/lib/services/redaction";
import { Table } from "@/components/ui";
import { reviewRedactionAction } from "./actions";

const PRIMARY =
  "inline-flex items-center gap-3 rounded-[32px] bg-accent px-4 py-1.5 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover";
const DANGER =
  "inline-flex items-center gap-3 rounded-[32px] border border-signal px-4 py-1.5 text-[13px] text-signal transition-colors hover:bg-signal hover:text-white";

// Support's queue of redacted copies (A14): open the flattened file, approve (shareable) or reject.
export default async function AdminRedactionPage({ params }: PageProps<"/[locale]/admin/zacerneni">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const { user } = await requireRole("ADMIN", "SUPPORT");
  const dict = await getDictionary(locale);
  const queue = await redactionQueue(user.id);
  if (!queue.ok) notFound();
  const tr = (key: string) => t(dict, `admin.redaction.${key}`, {}, locale);

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("title")}.</h1>
      <p className="max-w-2xl text-sm text-ink/70">{tr("intro")}</p>
      {queue.versions.length === 0 ? (
        <p className="text-ink/70">{tr("empty")}</p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <thead>
              <tr>
                <th>{tr("document")}</th>
                <th>{tr("case")}</th>
                <th>{tr("received")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {queue.versions.map((v) => (
                <tr key={v.id} data-version-id={v.id}>
                  <td>
                    <a href={`/${locale}/admin/zacerneni/${v.id}/soubor`} target="_blank" rel="noreferrer" className="underline hover:text-accent">
                      {tr("open")}
                    </a>{" "}
                    <span className="font-mono text-ink/70">
                      {v.docType} · v{v.version}
                    </span>
                  </td>
                  <td className="font-mono">{v.caseId}</td>
                  <td className="font-mono">{fmtDate(v.createdAt, locale)}</td>
                  <td>
                    <form action={reviewRedactionAction} className="flex gap-2">
                      <input type="hidden" name="id" value={v.id} />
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
