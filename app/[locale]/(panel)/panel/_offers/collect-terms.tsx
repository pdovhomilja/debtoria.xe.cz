import type { Locale } from "@/lib/i18n/locales";
import { t, type Dict } from "@/lib/i18n/t";
import { fmtMoney, fmtPct } from "@/lib/i18n/format";
import { COLLECT_SCOPES, type CollectionTerms } from "@/lib/domain/deal-terms";

// COLLECT terms an agency proposes (C02): fee %, fixed costs, scope and duration. Shared by the
// channel, the deal page, the owner's comparison and the agency's offer page.
const FIELD = "rounded-[5px] border border-rule bg-transparent p-2 text-sm outline-none focus:border-accent";

export function CollectTermsFields({ dict, locale, value }: { dict: Dict; locale: Locale; value?: CollectionTerms | null }) {
  const tr = (key: string) => t(dict, `panel.deal.${key}`, {}, locale);
  return (
    <>
      <label className="flex flex-col text-[12px]">
        {tr("commission")}
        <input name="commissionPct" type="number" min="0.01" max="100" step="0.01" required defaultValue={value?.commissionPct} className={FIELD} />
      </label>
      <label className="flex flex-col text-[12px]">
        {tr("fixedCosts")}
        <input name="fixedCosts" type="number" min="0" step="0.01" defaultValue={value?.fixedCosts?.amount} className={FIELD} />
      </label>
      <label className="flex flex-col text-[12px]">
        {tr("scope")}
        <select name="scope" defaultValue={value?.scope ?? ""} className={FIELD}>
          <option value="">{tr("none")}</option>
          {COLLECT_SCOPES.map((s) => (
            <option key={s} value={s}>
              {tr(`scopes.${s}`)}
            </option>
          ))}
        </select>
      </label>
      <label className="flex flex-col text-[12px]">
        {tr("durationDays")}
        <input name="durationDays" type="number" min="1" max="3650" step="1" defaultValue={value?.durationDays ?? undefined} className={FIELD} />
      </label>
    </>
  );
}

// The form fields above as proposal input (empty fields are left out).
export function collectInput(formData: FormData) {
  const str = (k: string) => String(formData.get(k) ?? "").trim();
  return {
    ...(str("commissionPct") && { commissionPct: str("commissionPct") }),
    ...(str("fixedCosts") && { fixedCosts: str("fixedCosts") }),
    ...(str("scope") && { scope: str("scope") }),
    ...(str("durationDays") && { durationDays: Number(str("durationDays")) }),
  };
}

// The terms as label/value pairs for a definition list.
export function collectRows(c: CollectionTerms, dict: Dict, locale: Locale): [string, string, string][] {
  const tr = (key: string, vars: Record<string, string | number> = {}) => t(dict, `panel.deal.${key}`, vars, locale);
  return [
    ["commission", tr("commission"), fmtPct(c.commissionPct, locale)],
    ["fixedCosts", tr("fixedCosts"), c.fixedCosts ? fmtMoney(c.fixedCosts.amount, c.fixedCosts.currency, locale) : tr("none")],
    ["scope", tr("scope"), c.scope ? tr(`scopes.${c.scope}`) : tr("none")],
    ["durationDays", tr("durationDays"), c.durationDays ? tr("days", { n: c.durationDays }) : tr("none")],
  ];
}
