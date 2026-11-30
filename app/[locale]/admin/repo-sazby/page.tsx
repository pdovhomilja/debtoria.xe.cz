import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDate } from "@/lib/i18n/format";
import { requireRole } from "@/lib/authz";
import { listRepoRates } from "@/lib/services/interest";
import { Table } from "@/components/ui";
import { saveRepoRateAction } from "./actions";

const FIELD = "w-full min-w-32 rounded-[5px] border border-rule bg-transparent p-2 text-sm outline-none focus:border-accent";
const PRIMARY =
  "inline-flex w-fit items-center gap-3 rounded-[32px] bg-accent px-4 py-1.5 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover";
const RESULTS = ["SAVED", "INVALID", "FORBIDDEN"];

// The ČNB repo rates statutory late interest reads (B05, spec §10): one row per 1 January / 1 July,
// with the source. Saving the same date again corrects it (audited with the previous rate).
export default async function AdminRepoRatesPage({ params, searchParams }: PageProps<"/[locale]/admin/repo-sazby">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  await requireRole("ADMIN", "SUPPORT");
  const dict = await getDictionary(locale);
  const tr = (key: string) => t(dict, `admin.repoRates.${key}`, {}, locale);
  const rows = await listRepoRates();
  const result = (await searchParams).result;
  const rate = (v: string) => `${new Intl.NumberFormat(locale, { minimumFractionDigits: 2 }).format(Number(v))} %`;

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("title")}.</h1>
      <p className="max-w-2xl text-sm text-ink/70">{tr("intro")}</p>
      {typeof result === "string" && RESULTS.includes(result) ? <p className="text-sm">{tr(`result.${result}`)}</p> : null}

      {rows.length === 0 ? (
        <p className="text-ink/70">{tr("empty")}</p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <thead>
              <tr>
                <th>{tr("validFrom")}</th>
                <th>{tr("ratePct")}</th>
                <th>{tr("sourceUrl")}</th>
                <th>{tr("enteredAt")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.validFrom}>
                  <td className="font-mono">{fmtDate(new Date(`${r.validFrom}T00:00:00Z`), locale)}</td>
                  <td className="font-mono">{rate(r.ratePct)}</td>
                  <td>
                    <a href={r.sourceUrl} target="_blank" rel="noreferrer" className="underline hover:text-accent">
                      {r.sourceUrl}
                    </a>
                  </td>
                  <td className="font-mono">{fmtDate(r.enteredAt, locale)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}

      <form action={saveRepoRateAction} className="flex max-w-md flex-col gap-4">
        <input type="hidden" name="locale" value={locale} />
        <label className="flex flex-col gap-2 text-sm">
          {tr("validFrom")}
          <input type="date" name="validFrom" required className={FIELD} />
        </label>
        <label className="flex flex-col gap-2 text-sm">
          {tr("ratePct")}
          <input name="ratePct" required inputMode="decimal" className={FIELD} />
        </label>
        <label className="flex flex-col gap-2 text-sm">
          {tr("sourceUrl")}
          <input type="url" name="sourceUrl" required className={FIELD} />
        </label>
        <button type="submit" className={PRIMARY}>
          {tr("submit")}
        </button>
      </form>
    </div>
  );
}
