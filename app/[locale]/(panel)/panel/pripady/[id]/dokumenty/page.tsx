import { t } from "@/lib/i18n/t";
import { fmtDate } from "@/lib/i18n/format";
import { UPLOAD_KINDS } from "@/lib/services/documents";
import { Card, Table } from "@/components/ui";
import { CardShell, openCard } from "../card-shell";
import { uploadDocumentAction } from "./actions";

const UPLOAD_RESULTS = ["UPLOADED", "BAD_FILE"];

export default async function CaseDocumentsPage({ params, searchParams }: PageProps<"/[locale]/panel/pripady/[id]/dokumenty">) {
  const { locale, dict, card } = await openCard(params);
  const { upload } = await searchParams;
  const uploadKey = typeof upload === "string" ? (UPLOAD_RESULTS.includes(upload) ? upload : "FORBIDDEN") : null;
  return (
    <CardShell locale={locale} dict={dict} card={card} tab="documents">
      <div className="flex flex-col gap-6">
        {uploadKey ? (
          <Card className={uploadKey === "UPLOADED" ? "border-signal-green" : "border-signal"}>
            <p className="text-sm" role="status">
              {t(dict, `panel.card.documents.upload.result.${uploadKey}`, {}, locale)}
            </p>
          </Card>
        ) : null}
        {card.documents.length === 0 ? (
          <p className="py-3 text-sm text-ink/70">{t(dict, "panel.card.documents.empty", {}, locale)}</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr>
                  <th>{t(dict, "panel.card.documents.name", {}, locale)}</th>
                  <th>{t(dict, "panel.card.documents.source", {}, locale)}</th>
                  <th>{t(dict, "panel.card.documents.createdAt", {}, locale)}</th>
                </tr>
              </thead>
              <tbody>
                {card.documents.map((d) => (
                  <tr key={d.id}>
                    <td>
                      {d.source === "generated" ? (
                        t(dict, `panel.card.documents.type.${d.name}`, {}, locale)
                      ) : d.source === "version" ? (
                        <a href={`/api/doc/${d.id}`} className="hover:text-accent">
                          {t(dict, `wizard.step3.kind.${d.name}`, {}, locale)} · v{d.version}
                        </a>
                      ) : (
                        `${d.name} (${t(dict, `wizard.step3.kind.${d.kind}`, {}, locale)})`
                      )}
                    </td>
                    <td>{t(dict, `panel.card.documents.${d.source}`, {}, locale)}</td>
                    <td className="font-mono">{fmtDate(d.createdAt, locale)}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
        <form action={uploadDocumentAction} className="flex flex-col gap-3 border-t border-rule pt-6">
          <input type="hidden" name="locale" value={locale} />
          <input type="hidden" name="caseId" value={card.overview.id} />
          <h2 className="font-display text-xl font-medium">{t(dict, "panel.card.documents.upload.title", {}, locale)}</h2>
          <p className="text-sm text-ink/70">{t(dict, "panel.card.documents.upload.note", {}, locale)}</p>
          <label className="flex flex-col gap-2 text-sm">
            {t(dict, "wizard.step3.kindLabel", {}, locale)}
            <select name="docType" required className="w-fit border border-ink bg-paper px-3 py-2 text-sm">
              {UPLOAD_KINDS.map((k) => (
                <option key={k} value={k}>
                  {t(dict, `wizard.step3.kind.${k}`, {}, locale)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-2 text-sm">
            {t(dict, "panel.card.documents.upload.file", {}, locale)}
            <input type="file" name="file" required accept="application/pdf,image/png,image/jpeg" className="text-sm" />
          </label>
          <button
            type="submit"
            className="inline-flex w-fit items-center gap-3 rounded-[32px] bg-accent px-5 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover"
          >
            <span>{t(dict, "panel.card.documents.upload.submit", {}, locale)}</span>
            <span aria-hidden>→</span>
          </button>
        </form>
      </div>
    </CardShell>
  );
}
