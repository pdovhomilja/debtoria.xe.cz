import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtMoney } from "@/lib/i18n/format";
import { requireRole } from "@/lib/authz";
import { ledgerOverview, type LedgerRow } from "@/lib/services/ledger";
import { Table } from "@/components/ui";

// Read-only control overview of the four ledgers (A10). No action on this page writes anything.
export default async function AdminLedgersPage({ params }: PageProps<"/[locale]/admin/ucetnictvi">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  await requireRole("ADMIN", "SUPPORT");
  const dict = await getDictionary(locale);
  const o = await ledgerOverview();

  const sections: [string, LedgerRow[]][] = [
    ["feeCharges", o.feeCharges],
    ["feeCorrections", o.feeCorrections],
    ["feePayments", o.feePayments],
    ["purchasePrices", o.purchasePrices],
    ["debtorPayments", o.debtorPayments],
  ];

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">
        {t(dict, "admin.ledgers.title", {}, locale)}.
      </h1>
      <p className="max-w-2xl text-sm text-ink/70">{t(dict, "admin.ledgers.intro", {}, locale)}</p>

      {sections.map(([key, rows]) => (
        <section key={key} data-ledger={key}>
          <div className="border-b border-ink pb-2 font-mono text-[11px] uppercase tracking-[0.14em]">
            {t(dict, `admin.ledgers.${key}`, {}, locale)}
          </div>
          {rows.length === 0 ? (
            <p className="pt-5 text-ink/70">{t(dict, "admin.ledgers.empty", {}, locale)}</p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <thead>
                  <tr>
                    <th>{t(dict, "admin.ledgers.kind", {}, locale)}</th>
                    <th>{t(dict, "admin.ledgers.currency", {}, locale)}</th>
                    <th className="text-right">{t(dict, "admin.ledgers.count", {}, locale)}</th>
                    <th className="text-right">{t(dict, "admin.ledgers.sum", {}, locale)}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={`${r.kind}-${r.currency}`}>
                      <td className="font-mono">{r.kind}</td>
                      <td className="font-mono">{r.currency}</td>
                      <td className="text-right font-mono">{r.count}</td>
                      <td className="text-right font-mono">{fmtMoney(r.sum, r.currency, locale)}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            </div>
          )}
        </section>
      ))}
    </div>
  );
}
