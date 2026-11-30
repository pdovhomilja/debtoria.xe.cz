import { t } from "@/lib/i18n/t";
import { fmtDate, fmtMoney } from "@/lib/i18n/format";
import { Table } from "@/components/ui";
import { CardShell, openCard } from "../card-shell";

export default async function CaseItemsPage({ params }: PageProps<"/[locale]/panel/pripady/[id]/polozky">) {
  const { locale, dict, card } = await openCard(params);
  return (
    <CardShell locale={locale} dict={dict} card={card} tab="items">
      {card.items.length === 0 ? (
        <p className="py-3 text-sm text-ink/70">{t(dict, "panel.card.items.empty", {}, locale)}</p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <thead>
              <tr>
                <th>{t(dict, "panel.intake.sourceId", {}, locale)}</th>
                <th>{t(dict, "panel.card.items.description", {}, locale)}</th>
                <th>{t(dict, "panel.card.items.principal", {}, locale)}</th>
                <th>{t(dict, "panel.card.items.dueDate", {}, locale)}</th>
              </tr>
            </thead>
            <tbody>
              {card.items.map((i, n) => (
                <tr key={n}>
                  <td className="font-mono">{i.sourceId ?? "—"}</td>
                  <td>{i.label ?? "—"}</td>
                  <td className="font-mono">{fmtMoney(i.principal, i.currency, locale)}</td>
                  <td className="font-mono">{i.dueDate ? fmtDate(i.dueDate, locale) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </CardShell>
  );
}
