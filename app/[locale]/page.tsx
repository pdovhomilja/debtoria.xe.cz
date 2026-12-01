import Link from "next/link";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import type { Plan } from "@prisma/client";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t, type Dict } from "@/lib/i18n/t";
import { fmtDate, fmtMoney } from "@/lib/i18n/format";
import { env } from "@/lib/env";
import { listPlans } from "@/lib/services/subscriptions";
import { LanguageSwitcher } from "@/components/language-switcher";
import { CaseSlider, type CaseSliderCopy } from "./case-slider";
import "./landing.css";

// The synthetic sample case F1 (v1 spec §3.10): four invoices with these due dates and amounts.
// It is a sample claim on the case card, not a price; prices come from the Plan rows below.
const SAMPLE_INVOICES = [
  ["2026-001", "2026-06-29"],
  ["2026-002", "2026-07-27"],
  ["2026-003", "2026-08-31"],
  ["2026-004", "2026-09-28"],
] as const;
const SAMPLE_INVOICE_AMOUNT = 100_000;
const STAGES = ["manage", "attorney", "collect", "sell"] as const;
const TRUST = ["money", "audit", "identity", "attorney"] as const;

export default async function LandingPage({ params }: PageProps<"/[locale]">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  // The price list is read per request from the DB (and the build has no DB).
  await connection();

  const dict = await getDictionary(locale);
  const tr = (k: string, vars: Record<string, string> = {}) => t(dict, `landing.${k}`, vars, locale);

  let plans: Plan[] | null;
  try {
    // Production lists only APPROVED plans; sandbox shows TEST rows with their label.
    plans = (await listPlans(env.APP_ENV)).filter((p) => env.APP_ENV !== "production" || p.status === "APPROVED");
  } catch (e) {
    console.error("landing: price list unavailable", e);
    plans = null;
  }
  const money = (amount: Plan["priceMonthly"], plan: Plan) =>
    amount === null
      ? tr("pricing.onRequest")
      : fmtMoney(amount.toFixed(2), plan.currency, locale, amount.isInteger() ? 0 : 2);
  const paid = plans?.filter((p) => p.priceMonthly !== null && p.priceMonthly.gt(0)) ?? [];
  const free = plans?.find((p) => p.priceMonthly !== null && p.priceMonthly.eq(0));
  const ref = paid[0];
  const annualMonths = ref?.priceYearly ? ref.priceYearly.div(ref.priceMonthly!) : null;
  const trialDays = Math.max(0, ...paid.map((p) => p.trialDays));

  const currency = free?.currency ?? ref?.currency ?? "CZK";
  const copy: CaseSliderCopy = {
    slider: tr("flow.slider"),
    hint: tr("flow.hint"),
    sections: { manage: tr("sections.manage.name"), collect: tr("sections.collect.name"), sell: tr("sections.sell.name") },
    stages: STAGES.map((s) => ({
      name: tr(`flow.stages.${s}.name`),
      clause: tr(`flow.stages.${s}.clause`),
      body: tr(`flow.stages.${s}.body`),
    })),
    card: ((dict.landing as Dict).flow as Dict).card as Record<string, string>,
    reference: `CZ-${SAMPLE_INVOICES[0][1].slice(0, 4)}-000417`,
    invoices: SAMPLE_INVOICES.map(([n, due]) => ({
      label: tr("flow.card.invoice", { n }),
      due: tr("flow.card.due", { date: fmtDate(new Date(due), locale) }),
      amount: fmtMoney(SAMPLE_INVOICE_AMOUNT, currency, locale, 0),
    })),
    total: fmtMoney(SAMPLE_INVOICE_AMOUNT * SAMPLE_INVOICES.length, currency, locale, 0),
  };

  const signup = `/${locale}/signup`;
  const login = `/${locale}/login`;

  return (
    <div className="lp flex flex-1 flex-col">
      <header className="lp-bar">
        <Link href={`/${locale}`} className="lp-wordmark">
          {t(dict, "common.appName", {}, locale)}
        </Link>
        <nav className="lp-bar-nav" aria-label={tr("title")}>
          <a href="#jak">{tr("nav.how")}</a>
          <a href="#cenik">{tr("nav.pricing")}</a>
          <a href="#duvera">{tr("nav.trust")}</a>
        </nav>
        <div className="lp-bar-end">
          <span className="lp-bar-lang">
            <LanguageSwitcher />
          </span>
          <Link href={login} className="lp-bar-login">
            {t(dict, "auth.login", {}, locale)}
          </Link>
          <Link href={signup} className="lp-btn lp-btn--accent">
            {tr("nav.signup")}
          </Link>
        </div>
      </header>

      <main>
        {/* Hero: two fields meet at a waterline that cuts the second headline line. */}
        <section className="lp-hero">
          <h1 className="lp-hero-title">
            <span className="lp-hero-line">{tr("hero.line1")}</span>
            <span className="lp-hero-line">{tr("hero.line2")}</span>
          </h1>
          <p className="lp-hero-title lp-hero-title--under" aria-hidden>
            <span className="lp-hero-line">{tr("hero.line1")}</span>
            <span className="lp-hero-line">{tr("hero.line2")}</span>
          </p>
          <div className="lp-hero-foot">
            <p>{tr("hero.lede")}</p>
            <Link href={signup} className="lp-btn lp-btn--paper">
              {tr("hero.cta")} <span aria-hidden>→</span>
            </Link>
          </div>
        </section>

        {/* The three sections at poster scale. */}
        <section className="lp-sections" aria-labelledby="lp-sections-h">
          <h2 id="lp-sections-h" className="lp-sections-head">
            {tr("sections.heading")}
          </h2>
          <dl className="lp-sections-list">
            {(["manage", "collect", "sell"] as const).map((s) => (
              <div key={s} className="lp-sections-row lp-rise">
                <dt>{tr(`sections.${s}.name`)}</dt>
                <dd>{tr(`sections.${s}.body`)}</dd>
              </div>
            ))}
          </dl>
        </section>

        {/* One case through all three sections: the live thing. */}
        <section id="jak" className="lp-flow" aria-labelledby="lp-flow-h">
          <CaseSlider copy={copy} headingId="lp-flow-h" heading={tr("flow.heading")} />
        </section>

        {/* Pricing: the price list printed on a ticket. */}
        <section id="cenik" className="lp-pricing" aria-labelledby="lp-pricing-h">
          <div className="lp-pricing-head lp-rise">
            <h2 id="lp-pricing-h">{tr("pricing.heading")}</h2>
            <p>{tr("pricing.lede")}</p>
          </div>
          <div className="lp-ticket lp-rise">
            <div className="lp-ticket-main">
              <h3>{tr("pricing.ticket")}</h3>
              {plans && plans.length > 0 ? (
                <>
                  <table className="lp-plans">
                    <thead>
                      <tr>
                        <th scope="col">{tr("pricing.plan")}</th>
                        <th scope="col">{tr("pricing.cases")}</th>
                        <th scope="col">{tr("pricing.monthly")}</th>
                        <th scope="col">{tr("pricing.yearly")}</th>
                        <th scope="col">{tr("pricing.lawsuit")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {plans.map((plan) => (
                        <tr key={plan.id}>
                          <th scope="row">
                            {plan.name}
                            {plan.status === "TEST" ? <span className="lp-test">{tr("pricing.test")}</span> : null}
                          </th>
                          <td data-label={tr("pricing.cases")}>{plan.monthlyCaseLimit ?? tr("pricing.noLimit")}</td>
                          <td data-label={tr("pricing.monthly")}>{money(plan.priceMonthly, plan)}</td>
                          <td data-label={tr("pricing.yearly")}>{money(plan.priceYearly, plan)}</td>
                          <td data-label={tr("pricing.lawsuit")}>
                            {plan.includedDocTypes.includes("LAWSUIT_DRAFT") ? tr("pricing.included") : tr("pricing.notIncluded")}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <ul className="lp-ticket-terms">
                    {ref ? <li>{tr("pricing.vat", { pct: ref.vatPct.toFixed(0) })}</li> : null}
                    {annualMonths?.isInteger() ? <li>{tr("pricing.annual", { months: annualMonths.toFixed(0) })}</li> : null}
                    {trialDays > 0 ? <li>{tr("pricing.trial", { days: String(trialDays) })}</li> : null}
                    {plans.some((p) => p.status === "TEST") ? <li>{tr("pricing.testNote")}</li> : null}
                  </ul>
                </>
              ) : (
                <p className="lp-ticket-empty" role="status">
                  {tr("pricing.unavailable")}
                </p>
              )}
            </div>
            <div className="lp-ticket-stub">
              {free ? (
                <>
                  <p className="lp-ticket-price">{money(free.priceMonthly, free)}</p>
                  <p>{tr("pricing.stubLabel", { plan: free.name })}</p>
                </>
              ) : null}
              <Link href={signup} className="lp-ticket-cta">
                {tr("pricing.stubCta")} <span aria-hidden>→</span>
              </Link>
            </div>
          </div>
          <p className="lp-pricing-fees lp-rise">{tr("pricing.fees")}</p>
        </section>

        {/* Trust: what Debtoria watches, on tiles. */}
        <section id="duvera" className="lp-trust" aria-labelledby="lp-trust-h">
          <div className="lp-trust-grid">
            <h2 id="lp-trust-h" className="lp-trust-head lp-rise">
              {tr("trust.heading")}
            </h2>
            {TRUST.map((k) => (
              <div key={k} className="lp-trust-tile lp-rise">
                <h3>{tr(`trust.${k}.title`)}</h3>
                <p>{tr(`trust.${k}.body`)}</p>
              </div>
            ))}
          </div>
        </section>

        <section className="lp-close" aria-labelledby="lp-close-h">
          <h2 id="lp-close-h" className="lp-rise">
            {tr("finalCta.title")}
          </h2>
          <div className="lp-close-actions lp-rise">
            <Link href={signup} className="lp-btn lp-btn--paper">
              {tr("finalCta.signup")} <span aria-hidden>→</span>
            </Link>
            <Link href={login} className="lp-btn lp-btn--outline">
              {tr("finalCta.login")}
            </Link>
          </div>
        </section>
      </main>

      <footer className="lp-foot">
        <p className="lp-foot-name" aria-hidden>
          {t(dict, "common.appName", {}, locale)}
        </p>
        <div className="lp-foot-row">
          <nav aria-label={t(dict, "common.appName", {}, locale)}>
            <a href="#jak">{tr("nav.how")}</a>
            <a href="#cenik">{tr("nav.pricing")}</a>
            <a href="#duvera">{tr("nav.trust")}</a>
            <Link href={`/${locale}/privacy`}>{tr("footer.privacy")}</Link>
          </nav>
          <LanguageSwitcher />
        </div>
        {env.APP_ENV === "sandbox" ? <p className="lp-foot-note">{tr("footer.sandboxDisclaimer")}</p> : null}
      </footer>
    </div>
  );
}
