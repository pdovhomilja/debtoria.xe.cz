import { t } from "@/lib/i18n/t";
import { fmtDate, fmtMoney } from "@/lib/i18n/format";
import { requireCreditorOrg } from "@/lib/authz";
import { debtorActivity } from "@/lib/services/debtor";
import { guard } from "@/lib/services/guard";
import { searchAgencyAction } from "../../vymahat/actions";
import { Card } from "@/components/ui";
import { CardShell, openCard } from "./card-shell";

export default async function CaseOverviewPage({ params, searchParams }: PageProps<"/[locale]/panel/pripady/[id]">) {
  const { locale, dict, card } = await openCard(params);
  const o = card.overview;
  const { user } = await requireCreditorOrg();
  const portal = await debtorActivity(user.id, o.id);
  // "Hledat agenturu" (C01): shown to whoever may publish the COLLECT offer; the D4 rule is checked on click.
  const canSearchAgency = (await guard(user.id, "offer.publishCollect", { kind: "case", caseId: o.id })).ok;
  const refused = (await searchParams).refused;
  const ts = (k: string, vars: Record<string, string | number> = {}) => t(dict, `panel.card.searchAgency.${k}`, vars, locale);
  const tp = (k: string, vars: Record<string, string | number> = {}) => t(dict, `panel.card.debtorPortal.${k}`, vars, locale);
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
      {canSearchAgency ? (
        <Card className="mt-8">
          <h2 className="mb-2 text-lg">{ts("title")}</h2>
          <p className="mb-4 max-w-2xl text-sm text-ink/70">{ts("intro")}</p>
          <form action={searchAgencyAction} className="flex flex-col items-start gap-3">
            <input type="hidden" name="locale" value={locale} />
            <input type="hidden" name="caseId" value={o.id} />
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="clientInstruction" />
              {ts("instruction")}
            </label>
            <button type="submit" className="rounded-[32px] border border-ink bg-ink px-5 py-2 text-[13px] text-paper hover:bg-accent">
              {ts("button")}
            </button>
            {typeof refused === "string" ? (
              <span className="text-[12px]">{refused === "ENTRY_RULE" || refused === "MISSING_REPO_RATE" ? ts(`refused.${refused}`) : ts("refused.other", { code: refused })}</span>
            ) : null}
          </form>
        </Card>
      ) : null}
      {portal.ok ? (
        <Card className="mt-8">
          <h2 className="mb-4 text-lg">{tp("title")}</h2>
          {portal.value.notices.length + portal.value.requests.length === 0 ? (
            <p className="text-sm text-ink/70">{tp("empty")}</p>
          ) : (
            <ul className="flex flex-col text-sm">
              {portal.value.notices.map((n) => (
                <li key={n.id} className="border-b border-rule py-2">
                  <span className="font-mono text-ink/70">{fmtDate(n.createdAt, locale)}</span> {tp("notice", { amount: fmtMoney(n.amount, n.currency, locale) })}
                </li>
              ))}
              {portal.value.requests.map((r) => (
                <li key={r.id} className="border-b border-rule py-2">
                  <span className="font-mono text-ink/70">{fmtDate(r.createdAt, locale)}</span> <strong>{tp(r.kind, { count: r.instalments ?? 0 })}</strong>
                  <p className="mt-1 whitespace-pre-wrap">{r.message}</p>
                </li>
              ))}
            </ul>
          )}
        </Card>
      ) : null}
    </CardShell>
  );
}
