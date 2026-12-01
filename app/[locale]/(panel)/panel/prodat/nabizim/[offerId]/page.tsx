import { randomUUID } from "node:crypto";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { offerBalance, quoteListingAd, readOffer } from "@/lib/services/offers";
import { compareProposals } from "@/lib/services/deals";
import { fmtMoney, fmtPct } from "@/lib/i18n/format";
import { dealStatusKey } from "@/lib/domain/deal-machine";
import { Badge, Card } from "@/components/ui";
import { Summary } from "../../../_offers/offer-pages";
import { OwedRows } from "../../../_offers/owed-rows";
import { highlightAction } from "../actions";

// One of the firm's own SELL offers (D01): its U0 summary and the paid "Zvýraznit" with the price shown first.
// D02: the buyers' binding offers, oldest first, each opening its deal for approval (picking writes nothing).
export default async function OwnOfferPage({ params, searchParams }: PageProps<"/[locale]/panel/prodat/nabizim/[offerId]">) {
  const { locale, offerId } = await params;
  if (!isLocale(locale)) notFound();
  const { user, org } = await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const tr = (k: string, vars: Record<string, string | number> = {}) => t(dict, `panel.ownOffers.${k}`, vars, locale);
  const read = await readOffer(user.id, org.id, offerId, env.APP_ENV);
  if (!read.ok || read.offer.type !== "SELL" || !read.offer.own) notFound();
  const quote = await quoteListingAd(user.id, offerId, env.APP_ENV);
  const bids = await compareProposals(user.id, org.id, offerId);
  const balance = await offerBalance(user.id, org.id, offerId);
  const result = (await searchParams).result;

  return (
    <div className="flex flex-col gap-8">
      <Link href={`/${locale}/panel/prodat/nabizim`} className="text-[13px] underline hover:text-accent">
        {tr("back")}
      </Link>
      <Card>
        <div className="mb-4 flex gap-3">
          <Badge>{t(dict, "panel.offers.type.SELL", {}, locale)}</Badge>
          {read.offer.highlighted ? <Badge tone="success">{t(dict, "panel.offers.highlighted", {}, locale)}</Badge> : null}
        </div>
        <Summary offer={read.offer} dict={dict} locale={locale} />
        {balance ? (
          <dl className="mt-4 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-sm">
            <OwedRows owed={balance.owed} currency={balance.currency} dict={dict} locale={locale} />
          </dl>
        ) : null}
      </Card>
      <Card>
        <h2 className="mb-2 text-lg">{tr("bids.title")}</h2>
        <p className="mb-4 max-w-2xl text-sm text-ink/70">{tr("bids.intro")}</p>
        {!bids.ok || bids.proposals.length === 0 ? (
          <p className="text-sm text-ink/70">{tr("bids.empty")}</p>
        ) : (
          <ul className="flex flex-col gap-3">
            {bids.proposals.map((p) => (
              <li key={p.dealId} data-deal-id={p.dealId} className="flex flex-wrap items-center gap-4 text-sm">
                <span className="font-mono">{p.agency}</span>
                <span className="font-mono">{p.price ? fmtMoney(p.price.amount, p.price.currency, locale) : "—"}</span>
                <Badge tone={p.status === "AWAITING_COUNTERPARTY" ? "warning" : "default"}>{t(dict, `panel.deal.status.${dealStatusKey(p.status, p.approvedByOwner)}`, {}, locale)}</Badge>
                <Link href={`/${locale}/panel/dohoda/${p.dealId}`} className="text-[13px] underline hover:text-accent">
                  {tr("bids.pick")}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card>
        <h2 className="mb-2 text-lg">{tr("highlight.title")}</h2>
        <p className="mb-4 max-w-2xl text-sm text-ink/70">{tr("highlight.intro")}</p>
        {quote.ok && quote.highlighted ? (
          <p className="text-sm">{tr("highlight.done")}</p>
        ) : quote.ok && quote.price ? (
          <form action={highlightAction} className="flex flex-col items-start gap-3">
            <input type="hidden" name="locale" value={locale} />
            <input type="hidden" name="offerId" value={offerId} />
            <input type="hidden" name="idempotencyKey" value={randomUUID()} />
            <p className="font-mono text-sm">{tr("highlight.price", { price: quote.price.price, currency: quote.price.currency, vat: fmtPct(quote.price.vatPct, locale) })}</p>
            <button type="submit" className="rounded-[32px] border border-ink bg-ink px-5 py-2 text-[13px] text-paper hover:bg-accent">
              {tr("highlight.button")}
            </button>
          </form>
        ) : (
          <p className="text-sm text-ink/70">{tr("highlight.unavailable")}</p>
        )}
        {typeof result === "string" && result !== "ORDERED" ? <p className="mt-2 text-[12px]">{t(dict, "panel.offers.refused", { code: result }, locale)}</p> : null}
      </Card>
    </div>
  );
}
