import Link from "next/link";
import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDateTime } from "@/lib/i18n/format";
import { requireCreditorOrg } from "@/lib/authz";
import { compareProposals } from "@/lib/services/deals";
import { offerBalance } from "@/lib/services/offers";
import { dealStatusKey } from "@/lib/domain/deal-machine";
import { Badge, Card } from "@/components/ui";
import { collectRows } from "../../_offers/collect-terms";
import { OwedRows } from "../../_offers/owed-rows";
import { pickProposalAction } from "./actions";

const BUTTON = "rounded-[32px] border border-ink px-4 py-1.5 text-[13px] hover:bg-ink hover:text-paper";

// The owner's comparison of the agencies' proposals on its COLLECT offer (C02), oldest first. Picking
// one opens its deal for approval; it approves and reserves nothing.
export default async function ProposalsPage({ params, searchParams }: PageProps<"/[locale]/panel/vymahat/[offerId]">) {
  const { locale, offerId } = await params;
  if (!isLocale(locale)) notFound();
  const { user, org } = await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const r = await compareProposals(user.id, org.id, offerId);
  if (!r.ok || r.type !== "COLLECT") notFound();
  const balance = await offerBalance(user.id, org.id, offerId);
  const { refused } = await searchParams;
  const tr = (key: string, vars: Record<string, string | number> = {}) => t(dict, `panel.proposals.${key}`, vars, locale);

  return (
    <div className="flex flex-col gap-8">
      <Link href={`/${locale}/panel/vymahat/nabidky/${offerId}`} className="text-[13px] underline hover:text-accent">
        {tr("back")}
      </Link>
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("title")}.</h1>
      <p className="max-w-2xl text-sm text-ink/70">{tr("intro")}</p>
      {balance ? (
        <Card>
          <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-sm">
            <OwedRows owed={balance.owed} currency={balance.currency} dict={dict} locale={locale} />
          </dl>
        </Card>
      ) : null}
      {typeof refused === "string" ? (
        <Card className="border-signal-yellow">
          <p className="text-sm">{t(dict, "panel.deal.refused", { code: refused }, locale)}</p>
        </Card>
      ) : null}
      {r.proposals.length === 0 ? (
        <p className="text-sm text-ink/70">{tr("empty")}</p>
      ) : (
        <ul className="grid gap-4 md:grid-cols-2">
          {r.proposals.map((p) => (
            <li key={p.dealId} data-deal-id={p.dealId}>
              <Card>
                <div className="mb-3 flex items-center justify-between gap-3">
                  <span className="font-mono text-sm">{p.agency}</span>
                  <Badge tone={p.status === "AWAITING_COUNTERPARTY" ? "warning" : "default"}>{t(dict, `panel.deal.status.${dealStatusKey(p.status, p.approvedByOwner)}`, {}, locale)}</Badge>
                </div>
                <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-sm">
                  {[
                    ...(p.collection ? collectRows(p.collection, dict, locale) : []),
                    ["version", t(dict, "panel.deal.version", {}, locale), String(p.n)],
                    ["proposedAt", tr("proposedAt"), fmtDateTime(p.proposedAt, locale)],
                    ["updatedAt", tr("updatedAt"), fmtDateTime(p.updatedAt, locale)],
                  ].map(([key, label, value]) => (
                    <div key={key} data-field={key} className="contents">
                      <dt className="text-ink/70">{label}</dt>
                      <dd className="font-mono">{value}</dd>
                    </div>
                  ))}
                </dl>
                <form action={pickProposalAction} className="mt-4">
                  <input type="hidden" name="locale" value={locale} />
                  <input type="hidden" name="offerId" value={offerId} />
                  <input type="hidden" name="dealId" value={p.dealId} />
                  <button type="submit" className={BUTTON}>
                    {tr("pick")}
                  </button>
                </form>
              </Card>
            </li>
          ))}
        </ul>
      )}
      <p className="max-w-2xl text-[12px] text-ink/70">{tr("pickNote")}</p>
    </div>
  );
}
