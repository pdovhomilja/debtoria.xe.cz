import { t } from "@/lib/i18n/t";
import { fmtDate, fmtMoney } from "@/lib/i18n/format";
import { Table } from "@/components/ui";
import { CardShell, openCard } from "../card-shell";

export default async function CasePaymentsPage({ params }: PageProps<"/[locale]/panel/pripady/[id]/platby">) {
  const { locale, dict, card } = await openCard(params);
  return (
    <CardShell locale={locale} dict={dict} card={card} tab="payments">
      {card.payments.length === 0 ? (
        <p className="py-3 text-sm text-ink/70">{t(dict, "panel.card.payments.empty", {}, locale)}</p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <thead>
              <tr>
                <th>{t(dict, "panel.card.payments.amount", {}, locale)}</th>
                <th>{t(dict, "panel.card.payments.method", {}, locale)}</th>
                <th>{t(dict, "panel.card.payments.status", {}, locale)}</th>
                <th>{t(dict, "panel.card.payments.receivedAt", {}, locale)}</th>
              </tr>
            </thead>
            <tbody>
              {card.payments.map((p) => (
                <tr key={p.id}>
                  <td className="font-mono">{fmtMoney(p.amount, p.currency, locale)}</td>
                  <td>{p.method}</td>
                  <td>{t(dict, `panel.card.payments.statusLabel.${p.status}`, {}, locale)}</td>
                  <td className="font-mono">{p.receivedAt ? fmtDate(p.receivedAt, locale) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </CardShell>
  );
}
