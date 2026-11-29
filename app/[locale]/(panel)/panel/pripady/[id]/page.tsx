import { t } from "@/lib/i18n/t";
import { fmtDate, fmtMoney } from "@/lib/i18n/format";
import { Card } from "@/components/ui";
import { CardShell, openCard } from "./card-shell";

export default async function CaseOverviewPage({ params }: PageProps<"/[locale]/panel/pripady/[id]">) {
  const { locale, dict, card } = await openCard(params);
  const o = card.overview;
  const rows: [string, string][] = [
    [t(dict, "case.debtor", {}, locale), o.debtorName],
    [t(dict, "panel.card.debtorKind.label", {}, locale), t(dict, `panel.card.debtorKind.${o.debtorKind}`, {}, locale)],
    [t(dict, "case.amount", {}, locale), fmtMoney(o.amount, o.currency, locale)],
    [t(dict, "case.dueDate", {}, locale), o.dueDate ? fmtDate(o.dueDate, locale) : "—"],
    [t(dict, "panel.card.origin.label", {}, locale), t(dict, `panel.card.origin.${o.origin}`, {}, locale)],
    [t(dict, "panel.card.manageStage.label", {}, locale), t(dict, `panel.card.manageStage.${o.manageStage}`, {}, locale)],
    [
      t(dict, "panel.card.collectionStatus", {}, locale),
      o.collectionStatus ? t(dict, `common.status.${o.collectionStatus}`, {}, locale) : "—",
    ],
    [t(dict, "panel.card.disputeState.label", {}, locale), t(dict, `panel.card.disputeState.${o.disputeState}`, {}, locale)],
    [t(dict, "case.createdAt", {}, locale), fmtDate(o.createdAt, locale)],
  ];
  return (
    <CardShell locale={locale} dict={dict} card={card} tab="overview">
      <Card>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-8 gap-y-3 text-sm">
          {rows.map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-[11px] uppercase tracking-[0.14em] text-ink/70">{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </Card>
    </CardShell>
  );
}
