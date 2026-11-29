import { t } from "@/lib/i18n/t";
import { fmtDate } from "@/lib/i18n/format";
import { Table } from "@/components/ui";
import { CardShell, openCard } from "../card-shell";

export default async function CaseDocumentsPage({ params }: PageProps<"/[locale]/panel/pripady/[id]/dokumenty">) {
  const { locale, dict, card } = await openCard(params);
  return (
    <CardShell locale={locale} dict={dict} card={card} tab="documents">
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
                    {d.source === "generated"
                      ? t(dict, `panel.card.documents.type.${d.name}`, {}, locale)
                      : `${d.name} (${t(dict, `wizard.step3.kind.${d.kind}`, {}, locale)})`}
                  </td>
                  <td>{t(dict, `panel.card.documents.${d.source}`, {}, locale)}</td>
                  <td className="font-mono">{fmtDate(d.createdAt, locale)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </CardShell>
  );
}
