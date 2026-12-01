import { randomUUID } from "node:crypto";
import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDate, fmtMoney, fmtPct } from "@/lib/i18n/format";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { readPackages } from "@/lib/services/packages";
import { Badge, Card } from "@/components/ui";
import { orderPackageAction } from "./actions";

const BUTTON =
  "inline-flex w-fit items-center gap-3 rounded-[32px] bg-accent px-5 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover";
const RESULTS = ["ORDERED", "PLAN_REQUIRED", "READ_ONLY", "PACKAGE_NOT_AVAILABLE", "NO_PLAN", "NOT_FOUND", "IDENTITY_REQUIRED", "REPRESENTATION_REQUIRED", "MFA_REQUIRED", "PACKAGE_REQUIRED", "PACKAGE_EXHAUSTED", "PACKAGE_EXPIRED"];

// Balíčky (B12): packages the firm may order (Config.d6, TEST price labelled ZKUŠEBNÍ) and its
// balances with units left. Ordering needs the acting person; nothing is ever bought automatically.
export default async function PackagesPage({ params, searchParams }: PageProps<"/[locale]/panel/balicky">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const { org } = await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const sp = await searchParams;
  const result = typeof sp.result === "string" ? (RESULTS.includes(sp.result) ? sp.result : "FORBIDDEN") : null;
  const tr = (k: string, vars: Record<string, string> = {}) => t(dict, `panel.packages.${k}`, vars, locale);
  const { offers, priceListStatus, balances } = await readPackages(org.id, env.APP_ENV);

  return (
    <div className="flex flex-col gap-8">
      <h1 className="font-display text-[clamp(28px,3.5vw,48px)] font-medium tracking-[-0.01em]">{tr("title")}</h1>
      <p className="max-w-[70ch] text-sm">{tr("intro")}</p>

      {result ? (
        <Card className={result === "ORDERED" ? "border-signal-green" : "border-signal"}>
          <p className="text-sm" role="status">{tr(`result.${result}`)}</p>
        </Card>
      ) : null}

      {offers.length === 0 ? <p className="text-sm">{tr("noOffers")}</p> : null}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {offers.map((p) => (
          <Card key={p.code}>
            <form action={orderPackageAction} className="flex flex-col gap-3">
              <div className="flex items-baseline justify-between gap-3">
                <h2 className="font-display text-xl font-medium">{tr("units", { n: String(p.units) })}</h2>
                {priceListStatus === "TEST" ? <Badge>{tr("test")}</Badge> : null}
              </div>
              <p className="text-sm">{tr("validDays", { days: String(p.validDays) })}</p>
              <p className="font-mono text-lg">{fmtMoney(p.price, p.currency, locale)}</p>
              <p className="text-xs text-ink/70">{tr("vat", { pct: fmtPct(p.vatPct, locale) })}</p>
              <input type="hidden" name="locale" value={locale} />
              <input type="hidden" name="packageCode" value={p.code} />
              <input type="hidden" name="idempotencyKey" value={randomUUID()} />
              <button type="submit" className={BUTTON}>
                {tr("order")}
              </button>
            </form>
          </Card>
        ))}
      </div>

      <section className="flex flex-col gap-3">
        <h2 className="font-display text-xl font-medium">{tr("balances")}</h2>
        {balances.length === 0 ? (
          <p className="text-sm">{tr("none")}</p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead>
              <tr className="border-b border-rule">
                <th className="py-2">{tr("title")}</th>
                <th className="py-2">{tr("left")}</th>
                <th className="py-2">{tr("validUntil")}</th>
                <th className="py-2" />
              </tr>
            </thead>
            <tbody>
              {balances.map((b) => (
                <tr key={b.id} className="border-b border-rule">
                  <td className="py-2 font-mono">{b.packageCode}</td>
                  <td className="py-2 font-mono">
                    {b.left} / {b.unitsTotal}
                  </td>
                  <td className="py-2">{fmtDate(b.validUntil, locale)}</td>
                  <td className="py-2">
                    <Badge>{tr(`state.${b.state}`)}</Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
