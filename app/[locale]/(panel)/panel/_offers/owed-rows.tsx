import type { Locale } from "@/lib/i18n/locales";
import { t, type Dict } from "@/lib/i18n/t";
import { fmtMoney } from "@/lib/i18n/format";

type Owed = { principal: string; lateInterest: string; interest: string; costs: string; total: string };

// U06: what the case owes today, as the case card computes it (principal + interest + costs), for a
// grid <dl>. Labels are the card's. Without a number (a repo rate is missing) nothing is shown.
export function OwedRows({ owed, currency, dict, locale }: { owed: Owed | null; currency: string; dict: Dict; locale: Locale }) {
  if (!owed) return null;
  return (["principal", "lateInterest", "interest", "costs", "total"] as const).map((k) => (
    <div key={k} data-field={`balance${k[0].toUpperCase()}${k.slice(1)}`} className="contents">
      <dt className={k === "total" ? "font-medium" : "text-ink/70"}>{t(dict, `panel.card.payments.balance.${k}`, {}, locale)}</dt>
      <dd className={k === "total" ? "font-medium" : undefined}>{fmtMoney(owed[k], currency, locale)}</dd>
    </div>
  ));
}
