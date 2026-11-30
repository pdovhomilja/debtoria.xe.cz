import Link from "next/link";
import { notFound } from "next/navigation";
import type { DealType } from "@prisma/client";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale, type Locale } from "@/lib/i18n/locales";
import { t, type Dict } from "@/lib/i18n/t";
import { fmtDate } from "@/lib/i18n/format";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { listOffers, readOffer } from "@/lib/services/offers";
import type { OfferView } from "@/lib/domain/offer-projection";
import { Badge, Card } from "@/components/ui";
import { expressInterestAction } from "./actions";

// U0 pages (A11): everything shown comes from the whitelisted OfferView, nothing else.
const SLUG: Record<DealType, string> = { COLLECT: "vymahat", SELL: "prodat" };
const MODULE: Record<DealType, string> = { COLLECT: "collect", SELL: "sell" };

export function Summary({ offer, dict, locale }: { offer: OfferView; dict: Dict; locale: Locale }) {
  const s = offer.summary;
  const tr = (key: string, vars: Record<string, string | number> = {}) => t(dict, `panel.offers.${key}`, vars, locale);
  const rows: [string, string][] = [
    ["amountBand", `${tr(`band.${s.amountBand}`)} ${s.currency}`],
    ["ageDays", s.ageDays === null ? tr("unknown") : tr("days", { n: s.ageDays })],
    ["claimType", tr(`claimType.${s.claimType}`)],
    ["district", s.district ?? tr("unknown")],
    ["disputeState", tr(`disputeState.${s.disputeState}`)],
    ["evidenceLevel", tr(`evidenceLevel.${s.evidenceLevel}`)],
    ["publishedAt", offer.publishedAt ? fmtDate(offer.publishedAt, locale) : "—"],
  ];
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-ink/70">{tr(`field.${k}`)}</dt>
          <dd className="font-mono">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Refused({ code, dict, locale }: { code: string; dict: Dict; locale: Locale }) {
  if (code === "NOT_FOUND") notFound();
  const body = code === "FEATURE_DISABLED" ? t(dict, "panel.comingSoonBody", {}, locale) : t(dict, "panel.offers.refused", { code }, locale);
  return (
    <Card className="border-signal-yellow">
      <p className="text-sm">{body}</p>
    </Card>
  );
}

export async function OfferListPage({ type, params }: { type: DealType; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const { user, org } = await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const result = await listOffers(user.id, org.id, type, env.APP_ENV);

  return (
    <div className="flex flex-col gap-8">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">
        {t(dict, `panel.sections.${MODULE[type]}.title`, {}, locale)} · {t(dict, "panel.offers.title", {}, locale)}.
      </h1>
      <p className="max-w-2xl text-sm text-ink/70">{t(dict, "panel.offers.intro", {}, locale)}</p>
      {!result.ok ? (
        <Refused code={result.code} dict={dict} locale={locale} />
      ) : result.offers.length === 0 ? (
        <p className="text-sm text-ink/70">{t(dict, "panel.offers.empty", {}, locale)}</p>
      ) : (
        <ul className="grid gap-4 md:grid-cols-2">
          {result.offers.map((o) => (
            <li key={o.id} data-offer-id={o.id}>
              <Card>
                <div className="mb-3 flex items-center justify-between gap-3">
                  <Badge>{t(dict, `panel.offers.type.${o.type}`, {}, locale)}</Badge>
                  {o.own ? <Badge tone="warning">{t(dict, "panel.offers.own", {}, locale)}</Badge> : null}
                  {o.interested ? <Badge tone="success">{t(dict, "panel.offers.interest", {}, locale)}</Badge> : null}
                  {o.highlighted ? <Badge tone="success">{t(dict, "panel.offers.highlighted", {}, locale)}</Badge> : null}
                </div>
                <Summary offer={o} dict={dict} locale={locale} />
                <Link href={`/${locale}/panel/${SLUG[type]}/nabidky/${o.id}`} className="mt-4 inline-block text-[13px] underline hover:text-accent">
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

export async function OfferDetailPage({
  type,
  params,
  searchParams,
}: {
  type: DealType;
  params: Promise<{ locale: string; id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { locale, id } = await params;
  if (!isLocale(locale)) notFound();
  const { user, org } = await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const result = await readOffer(user.id, org.id, id, env.APP_ENV);
  if (result.ok && result.offer.type !== type) notFound();
  const refused = (await searchParams).refused;

  return (
    <div className="flex flex-col gap-8">
      <Link href={`/${locale}/panel/${SLUG[type]}/nabidky`} className="text-[13px] underline hover:text-accent">
        {t(dict, "panel.offers.back", {}, locale)}
      </Link>
      {!result.ok ? (
        <Refused code={result.code} dict={dict} locale={locale} />
      ) : (
        <Card>
          <div className="mb-4">
            <Badge>{t(dict, `panel.offers.type.${result.offer.type}`, {}, locale)}</Badge>
          </div>
          <Summary offer={result.offer} dict={dict} locale={locale} />
          {result.offer.own ? (
            <div className="mt-6 flex flex-col items-start gap-2 text-sm">
              <p className="text-ink/70">{t(dict, "panel.offers.own", {}, locale)}</p>
              {type === "COLLECT" ? (
                <Link href={`/${locale}/panel/vymahat/${result.offer.id}`} className="text-[13px] underline hover:text-accent">
                  {t(dict, "panel.offers.proposals", {}, locale)}
                </Link>
              ) : null}
            </div>
          ) : result.offer.interested ? (
            <form action={expressInterestAction} className="mt-6 flex flex-col items-start gap-2">
              <input type="hidden" name="locale" value={locale} />
              <input type="hidden" name="offerId" value={result.offer.id} />
              <input type="hidden" name="slug" value={SLUG[type]} />
              <p className="text-sm">{t(dict, "panel.offers.interestSent", {}, locale)}</p>
              <button type="submit" className="text-[13px] underline hover:text-accent">
                {t(dict, "panel.offers.openChannel", {}, locale)}
              </button>
            </form>
          ) : (
            <form action={expressInterestAction} className="mt-6 flex flex-col items-start gap-2">
              <input type="hidden" name="locale" value={locale} />
              <input type="hidden" name="offerId" value={result.offer.id} />
              <input type="hidden" name="slug" value={SLUG[type]} />
              <button type="submit" className="rounded-[32px] border border-ink bg-ink px-5 py-2 text-[13px] text-paper hover:bg-accent">
                {t(dict, "panel.offers.interest", {}, locale)}
              </button>
              <span className="text-[12px] text-ink/70">{t(dict, "panel.offers.interestNote", {}, locale)}</span>
              {typeof refused === "string" ? <span className="text-[12px]">{t(dict, "panel.offers.refused", { code: refused }, locale)}</span> : null}
            </form>
          )}
        </Card>
      )}
    </div>
  );
}
