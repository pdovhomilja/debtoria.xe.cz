import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtMoney } from "@/lib/i18n/format";
import { requireRole } from "@/lib/authz";
import { db } from "@/lib/db";
import { Table, Badge } from "@/components/ui";

export default async function AdminConfigPage({
  params,
}: PageProps<"/[locale]/admin/config">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  await requireRole("ADMIN");
  const dict = await getDictionary(locale);

  const rules = await db.pricingRule.findMany({
    orderBy: [{ countryCode: "asc" }, { minAmount: "asc" }],
  });

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">
        {t(dict, "admin.config.title", {}, locale)}.
      </h1>

      <section>
        <div className="flex items-center justify-between border-b border-ink pb-2 font-mono text-[11px] uppercase tracking-[0.14em]">
          <span>{t(dict, "admin.config.title", {}, locale)}</span>
          <span aria-hidden>({rules.length})</span>
        </div>
        {rules.length === 0 ? (
          <p className="pt-6 text-[12px] text-ink/70">{t(dict, "admin.config.empty", {}, locale)}</p>
        ) : (
          <div className="overflow-x-auto pt-6">
            <Table>
              <thead>
                <tr>
                  <th>{t(dict, "admin.config.country", {}, locale)}</th>
                  <th>{t(dict, "admin.config.band", {}, locale)}</th>
                  <th>{t(dict, "admin.config.maxAgeDays", {}, locale)}</th>
                  <th>{t(dict, "admin.config.platformPct", {}, locale)}</th>
                  <th>{t(dict, "admin.config.active", {}, locale)}</th>
                </tr>
              </thead>
              <tbody>
                {rules.map((r) => (
                  <tr key={r.id}>
                    <td className="font-mono">{r.countryCode}</td>
                    <td className="font-mono">
                      {fmtMoney(r.minAmount.toString(), "EUR", locale)} –{" "}
                      {r.maxAmount ? fmtMoney(r.maxAmount.toString(), "EUR", locale) : "∞"}
                    </td>
                    <td className="font-mono">{r.maxAgeDays ?? "—"}</td>
                    <td className="font-mono">{Number(r.platformPct).toFixed(2)}%</td>
                    <td>
                      <Badge tone={r.active ? "success" : "default"}>
                        {r.active
                          ? t(dict, "admin.config.activeYes", {}, locale)
                          : t(dict, "admin.config.activeNo", {}, locale)}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
      </section>
    </div>
  );
}
