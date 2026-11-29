import { t } from "@/lib/i18n/t";
import { fmtDate } from "@/lib/i18n/format";
import { Table } from "@/components/ui";
import { CardShell, openCard } from "../card-shell";

export default async function CaseHistoryPage({ params }: PageProps<"/[locale]/panel/pripady/[id]/historie">) {
  const { locale, dict, card } = await openCard(params);
  const state = (s: string | null) => (s ? t(dict, `common.status.${s}`, {}, locale) : "—");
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
                <th>{t(dict, "panel.card.history.change", {}, locale)}</th>
                <th>{t(dict, "panel.card.history.at", {}, locale)}</th>
              </tr>
            </thead>
            <tbody>
              {card.history.map((e) => (
                <tr key={e.id}>
                  <td>{t(dict, `case.event.${e.type}`, {}, locale)}</td>
                  <td>{e.fromState || e.toState ? `${state(e.fromState)} → ${state(e.toState)}` : "—"}</td>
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
