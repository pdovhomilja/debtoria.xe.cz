import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { requireCreditorOrg } from "@/lib/authz";
import { Card } from "@/components/ui";
import { createClaimCaseAction } from "./actions";
import { BUTTON, FIELD, resultKey } from "./form";

// SPRAVOVAT intake, step 1: who owes, and whether they are a business or a consumer (B01).
export default async function NewClaimCasePage({ params, searchParams }: PageProps<"/[locale]/panel/spravovat/novy">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const result = resultKey((await searchParams).result);
  const tr = (k: string) => t(dict, `panel.intake.${k}`, {}, locale);

  return (
    <div className="flex max-w-2xl flex-col gap-8">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("title")}.</h1>
      <p className="text-sm text-ink/70">{tr("intro")}</p>
      {result ? (
        <Card className="border-signal">
          <p className="text-sm" role="status">{tr(`result.${result}`)}</p>
        </Card>
      ) : null}
      <form action={createClaimCaseAction} className="flex flex-col gap-4">
        <input type="hidden" name="locale" value={locale} />
        <h2 className="font-display text-xl font-medium">{tr("step1")}</h2>
        <fieldset className="flex flex-col gap-2 text-sm">
          <legend className="mb-2">{t(dict, "panel.card.debtorKind.label", {}, locale)}</legend>
          {(["BUSINESS", "CONSUMER"] as const).map((k) => (
            <label key={k} className="flex items-center gap-2">
              <input type="radio" name="debtorKind" value={k} defaultChecked={k === "BUSINESS"} required />
              {t(dict, `panel.card.debtorKind.${k}`, {}, locale)}
            </label>
          ))}
        </fieldset>
        <label className="flex flex-col gap-2 text-sm">
          {tr("debtorType")}
          <select name="debtorType" className={FIELD}>
            <option value="COMPANY">{t(dict, "wizard.step1.debtorType.company", {}, locale)}</option>
            <option value="INDIVIDUAL">{t(dict, "wizard.step1.debtorType.individual", {}, locale)}</option>
          </select>
        </label>
        <label className="flex flex-col gap-2 text-sm">
          {tr("debtorName")}
          <input name="name" required className={FIELD} />
        </label>
        <label className="flex flex-col gap-2 text-sm">
          {tr("country")}
          <select name="countryCode" className={FIELD}>
            <option value="CZ">CZ</option>
            <option value="SK">SK</option>
          </select>
        </label>
        <label className="flex flex-col gap-2 text-sm">
          {tr("vatId")}
          <input name="vatId" className={FIELD} />
        </label>
        <label className="flex flex-col gap-2 text-sm">
          {tr("email")}
          <input name="email" type="email" className={FIELD} />
        </label>
        <p className="text-sm text-ink/70">{tr("addressNote")}</p>
        {(["street", "city", "zip"] as const).map((k) => (
          <label key={k} className="flex flex-col gap-2 text-sm">
            {tr(k)}
            <input name={k} className={FIELD} />
          </label>
        ))}
        <button type="submit" className={BUTTON}>
          <span>{tr("continue")}</span>
          <span aria-hidden>→</span>
        </button>
      </form>
    </div>
  );
}
