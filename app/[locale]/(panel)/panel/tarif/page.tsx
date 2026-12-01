import Link from "next/link";
import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDate, fmtMoney, fmtPct } from "@/lib/i18n/format";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { billingProvider } from "@/lib/providers";
import { readTariff } from "@/lib/services/subscriptions";
import { Badge, Card } from "@/components/ui";
import { checkoutAction, portalAction, startTrialAction } from "./actions";

const BUTTON =
  "inline-flex w-fit items-center gap-3 rounded-[32px] bg-accent px-5 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover";
const RESULTS = ["TRIAL_STARTED", "PAID", "TRIAL_USED", "NO_SELF_CHECKOUT", "PLAN_NOT_APPROVED", "BILLING_UNAVAILABLE", "NOT_FOUND", "IDENTITY_REQUIRED", "REPRESENTATION_REQUIRED", "MFA_REQUIRED", "CHECKOUT_PENDING", "PORTAL_UNAVAILABLE"];

// Plan picker (B02): the Plan rows of this environment, the firm's plan, status and slots used this
// month. Monthly or annual; a trial once per firm; payment through the billing provider's checkout.
export default async function TariffPage({ params, searchParams }: PageProps<"/[locale]/panel/tarif">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const { org } = await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const sp = await searchParams;
  const period = sp.period === "YEAR" ? "YEAR" : "MONTH";
  const result = typeof sp.result === "string" ? (RESULTS.includes(sp.result) ? sp.result : "FORBIDDEN") : null;
  const tr = (k: string, vars: Record<string, string> = {}) => t(dict, `panel.tariff.${k}`, vars, locale);
  const { plans, state } = await readTariff(org.id, env.APP_ENV);
  const canTrial = state !== null && state.subscription === null;
  // Stripe customer portal (B03), for a firm whose subscription the provider runs.
  const canPortal = billingProvider().portal !== undefined && Boolean(state?.subscription?.providerRef);

  return (
    <div className="flex flex-col gap-8">
      <h1 className="font-display text-[clamp(28px,3.5vw,48px)] font-medium tracking-[-0.01em]">{tr("title")}</h1>

      {result ? (
        <Card className={["TRIAL_STARTED", "PAID", "CHECKOUT_PENDING"].includes(result) ? "border-signal-green" : "border-signal"}>
          <p className="text-sm" role="status">{tr(`result.${result}`)}</p>
        </Card>
      ) : null}

      {state ? (
        <Card className={state.status === "READ_ONLY" ? "border-signal" : ""}>
          <div className="flex flex-col gap-2 text-sm">
            <p className="font-display text-lg">{tr("current", { plan: state.plan.name })}</p>
            <p>
              <Badge>{tr(`status.${state.status}`)}</Badge>
              {state.subscription && state.status !== "FREE" ? (
                <span className="ml-3">{tr("until", { date: fmtDate(state.subscription.currentPeriodEnd, locale) })}</span>
              ) : null}
            </p>
            <p>
              {tr("used", { period: state.period })}{" "}
              <span className="font-mono">
                {state.used} / {state.limit ?? "∞"}
              </span>
            </p>
            {state.status === "READ_ONLY" ? <p>{tr("readOnlyBody")}</p> : null}
            {canPortal ? (
              <form action={portalAction}>
                <input type="hidden" name="locale" value={locale} />
                <button type="submit" className={BUTTON}>
                  {tr("portal")}
                </button>
              </form>
            ) : null}
          </div>
        </Card>
      ) : (
        <Card className="border-signal">
          <p className="text-sm">{t(dict, "panel.intake.result.NO_PLAN", {}, locale)}</p>
        </Card>
      )}

      <div className="flex gap-4 text-sm">
        {(["MONTH", "YEAR"] as const).map((p) => (
          <Link key={p} href={`/${locale}/panel/tarif?period=${p}`} className={p === period ? "font-medium underline" : "hover:text-accent"}>
            {tr(`period.${p}`)}
          </Link>
        ))}
      </div>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {plans.map((plan) => {
          const price = period === "YEAR" ? plan.priceYearly : plan.priceMonthly;
          const selfCheckout = plan.priceMonthly !== null && plan.priceMonthly.gt(0);
          const hidden = (
            <>
              <input type="hidden" name="locale" value={locale} />
              <input type="hidden" name="planCode" value={plan.code} />
              <input type="hidden" name="period" value={period} />
            </>
          );
          return (
            <Card key={plan.id} className={state?.plan.code === plan.code ? "border-ink" : ""}>
              <div className="flex flex-col gap-3">
                <div className="flex items-baseline justify-between gap-3">
                  <h2 className="font-display text-xl font-medium">{plan.name}</h2>
                  {plan.status === "TEST" ? <Badge>{tr("test")}</Badge> : null}
                </div>
                <p className="text-sm">
                  {plan.monthlyCaseLimit === null ? tr("noLimit") : tr("limit", { n: String(plan.monthlyCaseLimit) })}
                </p>
                <p className="font-mono text-lg">
                  {price === null ? tr("onRequest") : `${fmtMoney(price.toFixed(2), plan.currency, locale)} ${tr(`per.${period}`)}`}
                </p>
                {price !== null && price.gt(0) ? <p className="text-xs text-ink/70">{tr("vat", { pct: fmtPct(plan.vatPct, locale) })}</p> : null}
                {selfCheckout ? (
                  <div className="flex flex-wrap gap-3">
                    {canTrial && plan.trialDays > 0 ? (
                      <form action={startTrialAction}>
                        {hidden}
                        <button type="submit" className={BUTTON}>
                          {tr("trial", { days: String(plan.trialDays) })}
                        </button>
                      </form>
                    ) : null}
                    <form action={checkoutAction}>
                      {hidden}
                      <button type="submit" className={BUTTON}>
                        {tr("pay")}
                      </button>
                    </form>
                  </div>
                ) : null}
              </div>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
