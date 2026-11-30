import Link from "next/link";
import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { readOffer } from "@/lib/services/offers";
import { ownProposal } from "@/lib/services/deals";
import { Badge, Card } from "@/components/ui";
import { Summary } from "../../../_offers/offer-pages";
import { placeBindingOfferAction } from "../actions";

const BUTTON = "rounded-[32px] border border-ink bg-ink px-5 py-2 text-[13px] text-paper hover:bg-accent";

// One SELL offer in Kupuji (D02): the whitelisted summary and the buyer's binding price offer.
export default async function BuyOfferPage({ params, searchParams }: PageProps<"/[locale]/panel/prodat/kupuji/[offerId]">) {
  const { locale, offerId } = await params;
  if (!isLocale(locale)) notFound();
  const { user, org } = await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const tr = (k: string, vars: Record<string, string | number> = {}) => t(dict, `panel.buy.${k}`, vars, locale);
  const read = await readOffer(user.id, org.id, offerId, env.APP_ENV);
  if (!read.ok || read.offer.type !== "SELL") notFound();
  const mine = read.offer.own ? null : await ownProposal(user.id, org.id, offerId);
  const refused = (await searchParams).refused;

  return (
    <div className="flex flex-col gap-8">
      <Link href={`/${locale}/panel/prodat/kupuji`} className="text-[13px] underline hover:text-accent">
        {tr("back")}
      </Link>
      <Card>
        <div className="mb-4 flex gap-3">
          <Badge>{t(dict, "panel.offers.type.SELL", {}, locale)}</Badge>
          {read.offer.highlighted ? <Badge tone="success">{t(dict, "panel.offers.highlighted", {}, locale)}</Badge> : null}
        </div>
        <Summary offer={read.offer} dict={dict} locale={locale} />
      </Card>
      {read.offer.own ? (
        <p className="text-sm text-ink/70">{t(dict, "panel.offers.own", {}, locale)}</p>
      ) : (
        <Card>
          <h2 className="mb-2 text-lg">{tr("binding.title")}</h2>
          <p className="mb-4 max-w-2xl text-sm text-ink/70">{tr("binding.intro")}</p>
          {mine ? (
            <p className="mb-4 text-sm">
              {tr("binding.current", { n: mine.n })}{" "}
              <Link href={`/${locale}/panel/dohoda/${mine.dealId}`} className="underline hover:text-accent">
                {tr("binding.openDeal")}
              </Link>
            </p>
          ) : null}
          <form action={placeBindingOfferAction} className="flex flex-wrap items-end gap-4 text-sm">
            <input type="hidden" name="locale" value={locale} />
            <input type="hidden" name="offerId" value={offerId} />
            <label className="flex flex-col gap-1">
              {tr("binding.price")}
              <input name="price" inputMode="decimal" required className="border border-ink bg-paper px-3 py-1.5 text-sm" />
            </label>
            <button type="submit" className={BUTTON}>
              {tr("binding.submit")}
            </button>
          </form>
          {typeof refused === "string" ? <p className="mt-2 text-[12px]">{t(dict, "panel.offers.refused", { code: refused }, locale)}</p> : null}
        </Card>
      )}
    </div>
  );
}
