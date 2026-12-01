import { t } from "@/lib/i18n/t";
import { auditActionLabel } from "@/lib/i18n/labels";
import { fmtDate } from "@/lib/i18n/format";
import { Table } from "@/components/ui";
import { CardShell, openCard } from "../card-shell";

export default async function CaseHistoryPage({ params }: PageProps<"/[locale]/panel/pripady/[id]/historie">) {
  const { locale, dict, card } = await openCard(params);
  return (
    <CardShell locale={locale} dict={dict} card={card} tab="history">
      {card.history.length === 0 ? (
        <p className="py-3 text-sm text-ink/70">{t(dict, "panel.card.history.empty", {}, locale)}</p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <thead>
              <tr>
                <th>{t(dict, "panel.card.history.event", {}, locale)}</th>
                <th>{t(dict, "panel.card.history.at", {}, locale)}</th>
              </tr>
            </thead>
            <tbody>
              {card.history.map((e) => (
                <tr key={e.id}>
                  <td>{auditActionLabel(dict, locale, e.action)}</td>
                  <td className="font-mono">{fmtDate(e.createdAt, locale)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </CardShell>
  );
}
