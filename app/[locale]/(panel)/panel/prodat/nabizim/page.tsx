import Link from "next/link";
import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { listOffers } from "@/lib/services/offers";
import { Badge, Card } from "@/components/ui";
import { Summary } from "../../_offers/offer-pages";

// Nabízím (D01): the firm's own published SELL offers, from the same whitelisted U0 view buyers get.
export default async function OwnOffersPage({ params }: PageProps<"/[locale]/panel/prodat/nabizim">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const { user, org } = await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const tr = (k: string) => t(dict, `panel.ownOffers.${k}`, {}, locale);
  const result = await listOffers(user.id, org.id, "SELL", env.APP_ENV);
  const own = result.ok ? result.offers.filter((o) => o.own) : [];

  return (
    <div className="flex flex-col gap-8">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">
        {t(dict, "panel.sections.sell.title", {}, locale)} · {tr("title")}.
      </h1>
      <p className="max-w-2xl text-sm text-ink/70">{tr("intro")}</p>
      {!result.ok ? (
        <Card className="border-signal-yellow">
          <p className="text-sm">{result.code === "FEATURE_DISABLED" ? t(dict, "panel.comingSoonBody", {}, locale) : t(dict, "panel.offers.refused", { code: result.code }, locale)}</p>
        </Card>
      ) : own.length === 0 ? (
        <p className="text-sm text-ink/70">{tr("empty")}</p>
      ) : (
        <ul className="grid gap-4 md:grid-cols-2">
          {own.map((o) => (
            <li key={o.id} data-offer-id={o.id}>
              <Card>
                {o.highlighted ? (
                  <div className="mb-3">
                    <Badge tone="success">{t(dict, "panel.offers.highlighted", {}, locale)}</Badge>
                  </div>
                ) : null}
                <Summary offer={o} dict={dict} locale={locale} />
                <Link href={`/${locale}/panel/prodat/nabizim/${o.id}`} className="mt-4 inline-block text-[13px] underline hover:text-accent">
                  {t(dict, "panel.offers.open", {}, locale)}
                </Link>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
