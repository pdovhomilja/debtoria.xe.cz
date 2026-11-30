import Link from "next/link";
import { notFound } from "next/navigation";
import { DebtorKind } from "@prisma/client";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { listOffers, listWantedProfiles } from "@/lib/services/offers";
import type { OfferFilter } from "@/lib/domain/offer-projection";
import { Badge, Card } from "@/components/ui";
import { Summary } from "../../_offers/offer-pages";
import { closeWantedProfileAction, saveWantedProfileAction } from "./actions";

const BUTTON = "rounded-[32px] border border-ink bg-ink px-5 py-2 text-[13px] text-paper hover:bg-accent";
const INPUT = "border border-ink bg-paper px-3 py-1.5 text-sm";
const AMOUNT = /^\d{1,12}(\.\d{1,2})?$/;

// Kupuji (D02): published SELL offers, filtered by amount band, claim type and district, plus the
// firm's "hledám" profiles. Everything shown comes from the whitelisted OfferView.
export default async function BuyPage({ params, searchParams }: PageProps<"/[locale]/panel/prodat/kupuji">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const { user, org } = await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const tr = (k: string, vars: Record<string, string | number> = {}) => t(dict, `panel.buy.${k}`, vars, locale);
  const q = await searchParams;
  const str = (k: string) => (typeof q[k] === "string" && q[k] !== "" ? (q[k] as string) : undefined);
  const amount = (k: string) => (str(k) && AMOUNT.test(str(k)!) ? str(k) : undefined);
  const claimType = Object.values<string>(DebtorKind).includes(str("claimType") ?? "") ? (str("claimType") as DebtorKind) : undefined;
  const filter: OfferFilter = { minAmount: amount("minAmount"), maxAmount: amount("maxAmount"), claimType, district: str("district") };
  const result = await listOffers(user.id, org.id, "SELL", env.APP_ENV, filter);
  const wanted = await listWantedProfiles(user.id, org.id);
  const refused = str("refused");

  return (
    <div className="flex flex-col gap-8">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("title")}.</h1>
      <p className="max-w-2xl text-sm text-ink/70">{tr("intro")}</p>
      {refused ? (
        <Card className="border-signal-yellow">
          <p className="text-sm">{t(dict, "panel.offers.refused", { code: refused }, locale)}</p>
        </Card>
      ) : null}

      <Card>
        <form method="get" className="flex flex-wrap items-end gap-4 text-sm">
          <label className="flex flex-col gap-1">
            {tr("filter.minAmount")}
            <input name="minAmount" inputMode="decimal" defaultValue={filter.minAmount} className={INPUT} />
          </label>
          <label className="flex flex-col gap-1">
            {tr("filter.maxAmount")}
            <input name="maxAmount" inputMode="decimal" defaultValue={filter.maxAmount} className={INPUT} />
          </label>
          <label className="flex flex-col gap-1">
            {tr("filter.claimType")}
            <select name="claimType" defaultValue={filter.claimType ?? ""} className={INPUT}>
              <option value="">{tr("filter.any")}</option>
              {Object.values(DebtorKind).map((k) => (
                <option key={k} value={k}>
                  {t(dict, `panel.offers.claimType.${k}`, {}, locale)}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            {tr("filter.district")}
            <input name="district" defaultValue={filter.district} className={INPUT} />
          </label>
          <button type="submit" className={BUTTON}>
            {tr("filter.apply")}
          </button>
          <Link href={`/${locale}/panel/prodat/kupuji`} className="text-[13px] underline hover:text-accent">
            {tr("filter.reset")}
          </Link>
        </form>
        <p className="mt-3 text-[12px] text-ink/70">{tr("filter.note")}</p>
      </Card>

      {!result.ok ? (
        <Card className="border-signal-yellow">
          <p className="text-sm">{result.code === "FEATURE_DISABLED" ? t(dict, "panel.comingSoonBody", {}, locale) : t(dict, "panel.offers.refused", { code: result.code }, locale)}</p>
        </Card>
      ) : result.offers.length === 0 ? (
        <p className="text-sm text-ink/70">{tr("empty")}</p>
      ) : (
        <ul className="grid gap-4 md:grid-cols-2">
          {result.offers.map((o) => (
            <li key={o.id} data-offer-id={o.id}>
              <Card>
                <div className="mb-3 flex items-center gap-3">
                  <Badge>{t(dict, "panel.offers.type.SELL", {}, locale)}</Badge>
                  {o.own ? <Badge tone="warning">{t(dict, "panel.offers.own", {}, locale)}</Badge> : null}
                  {o.highlighted ? <Badge tone="success">{t(dict, "panel.offers.highlighted", {}, locale)}</Badge> : null}
                </div>
                <Summary offer={o} dict={dict} locale={locale} />
                <Link href={`/${locale}/panel/prodat/kupuji/${o.id}`} className="mt-4 inline-block text-[13px] underline hover:text-accent">
                  {tr("open")}
                </Link>
              </Card>
            </li>
          ))}
        </ul>
      )}

      <Card>
        <h2 className="mb-2 text-lg">{tr("wanted.title")}</h2>
        <p className="mb-4 max-w-2xl text-sm text-ink/70">{tr("wanted.intro")}</p>
        {wanted.ok && wanted.profiles.length > 0 ? (
          <ul className="mb-4 flex flex-col gap-2 text-sm">
            {wanted.profiles.map((p) => (
              <li key={p.id} data-wanted-id={p.id} className="flex flex-wrap items-center gap-3">
                <span className="font-mono">
                  {[p.minAmount && tr("wanted.from", { amount: p.minAmount }), p.maxAmount && tr("wanted.to", { amount: p.maxAmount })].filter(Boolean).join(" · ") || tr("wanted.any")}
                  {" · "}
                  {p.claimTypes.length ? p.claimTypes.map((k) => t(dict, `panel.offers.claimType.${k}`, {}, locale)).join(", ") : tr("wanted.any")}
                </span>
                <form action={closeWantedProfileAction}>
                  <input type="hidden" name="locale" value={locale} />
                  <input type="hidden" name="id" value={p.id} />
                  <button type="submit" className="text-[13px] underline hover:text-accent">
                    {tr("wanted.close")}
                  </button>
                </form>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mb-4 text-sm text-ink/70">{tr("wanted.empty")}</p>
        )}
        <form action={saveWantedProfileAction} className="flex flex-wrap items-end gap-4 text-sm">
          <input type="hidden" name="locale" value={locale} />
          <label className="flex flex-col gap-1">
            {tr("filter.minAmount")}
            <input name="minAmount" inputMode="decimal" className={INPUT} />
          </label>
          <label className="flex flex-col gap-1">
            {tr("filter.maxAmount")}
            <input name="maxAmount" inputMode="decimal" className={INPUT} />
          </label>
          {Object.values(DebtorKind).map((k) => (
            <label key={k} className="flex items-center gap-2">
              <input type="checkbox" name="claimTypes" value={k} />
              {t(dict, `panel.offers.claimType.${k}`, {}, locale)}
            </label>
          ))}
          <button type="submit" className={BUTTON}>
            {tr("wanted.save")}
          </button>
        </form>
      </Card>
    </div>
  );
}
