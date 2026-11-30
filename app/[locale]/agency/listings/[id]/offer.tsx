import type { Locale } from "@/lib/i18n/locales";
import { t, type Dict } from "@/lib/i18n/t";
import type { OfferView } from "@/lib/domain/offer-projection";
import type { ownProposal } from "@/lib/services/deals";
import { Badge, Card } from "@/components/ui";
import { Summary } from "@/app/[locale]/(panel)/panel/_offers/offer-pages";
import { CollectTermsFields, collectRows } from "@/app/[locale]/(panel)/panel/_offers/collect-terms";
import { proposeOnOfferAction } from "./actions";

const BUTTON = "rounded-[32px] border border-ink px-4 py-1.5 text-[13px] hover:bg-ink hover:text-paper";

// A COLLECT offer on the agency's side (C02): the U0 summary, the agency's current proposal and the
// form that proposes (or changes) its terms in its channel.
export function AgencyOffer({
  offer,
  proposal,
  refused,
  dict,
  locale,
}: {
  offer: OfferView;
  proposal: Awaited<ReturnType<typeof ownProposal>>;
  refused?: string;
  dict: Dict;
  locale: Locale;
}) {
  const tr = (key: string, vars: Record<string, string | number> = {}) => t(dict, `agency.offer.${key}`, vars, locale);
  const open = !proposal || proposal.status === "NEGOTIATING" || proposal.status === "AWAITING_COUNTERPARTY";
  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("title")}.</h1>
      <Card>
        <Summary offer={offer} dict={dict} locale={locale} />
      </Card>
      {refused ? (
        <Card className="border-signal-yellow">
          <p className="text-sm">{tr("refused", { code: refused })}</p>
        </Card>
      ) : null}
      {proposal ? (
        <Card>
          <div className="mb-3 flex items-center justify-between gap-3">
            <span className="text-[11px] uppercase tracking-[0.14em] text-ink/70">{tr("current")}</span>
            <Badge tone={proposal.status === "AWAITING_COUNTERPARTY" ? "warning" : "default"}>{t(dict, `panel.deal.status.${proposal.status}`, {}, locale)}</Badge>
          </div>
          <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-sm">
            {[["version", tr("version"), String(proposal.n)] as const, ...(proposal.collection ? collectRows(proposal.collection, dict, locale) : [])].map(([key, label, value]) => (
              <div key={key} data-field={key} className="contents">
                <dt className="text-ink/70">{label}</dt>
                <dd className="font-mono">{value}</dd>
              </div>
            ))}
          </dl>
        </Card>
      ) : null}
      {open ? (
        <Card>
          <form action={proposeOnOfferAction} className="flex flex-col gap-3 text-sm">
            <input type="hidden" name="locale" value={locale} />
            <input type="hidden" name="offerId" value={offer.id} />
            <h2 className="font-display text-2xl font-medium">{tr(proposal ? "update" : "propose")}</h2>
            <p className="text-ink/70">{tr("proposeNote")}</p>
            <CollectTermsFields dict={dict} locale={locale} value={proposal?.collection} />
            <button type="submit" className={`${BUTTON} self-start`}>
              {tr(proposal ? "update" : "propose")}
            </button>
          </form>
        </Card>
      ) : null}
    </div>
  );
}
