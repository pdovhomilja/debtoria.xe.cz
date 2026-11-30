import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDate, fmtMoney } from "@/lib/i18n/format";
import { requireRole } from "@/lib/authz";
import { completionQueue } from "@/lib/services/handover";
import { Card, Table } from "@/components/ui";
import { verifyCompletionAction } from "./actions";

const PRIMARY =
  "inline-flex items-center gap-3 rounded-[32px] bg-accent px-4 py-1.5 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover";

// Sale completion (D03, Config.d2.completionVerifiedBy SUPPORT): support opens the uploaded evidence
// and verifies it; the handover then moves the case to the buyer. The price is only recorded.
export default async function AdminCompletionPage({ params, searchParams }: PageProps<"/[locale]/admin/dokonceni">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  await requireRole("ADMIN", "SUPPORT");
  const dict = await getDictionary(locale);
  const tr = (key: string, vars: Record<string, string | number> = {}) => t(dict, `admin.completion.${key}`, vars, locale);
  const rows = await completionQueue();
  const { refused, done } = await searchParams;
  const confirmation = (at: Date | null, who: string) => `${tr(who)}: ${at ? `${tr("confirmed")} ${fmtDate(at, locale)}` : tr("notConfirmed")}`;

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("title")}.</h1>
      <p className="max-w-2xl text-sm text-ink/70">{tr("intro")}</p>
      {typeof refused === "string" ? (
        <Card className="border-signal-yellow">
          <p className="text-sm">{tr("refused", { code: refused })}</p>
        </Card>
      ) : done ? (
        <Card>
          <p className="text-sm">{tr("done")}</p>
        </Card>
      ) : null}
      {rows.length === 0 ? (
        <p className="text-ink/70">{tr("empty")}</p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <thead>
              <tr>
                <th>{tr("case")}</th>
                <th>{tr("parties")}</th>
                <th>{tr("price")}</th>
                <th>{tr("confirmations")}</th>
                <th>{tr("evidence")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.dealId} data-deal={r.dealId}>
                  <td>{r.caseReference}</td>
                  <td>
                    {r.seller} → {r.buyer}
                  </td>
                  <td>{fmtMoney(r.price.amount, r.price.currency, locale)}</td>
                  <td className="text-xs">
                    <span className="block">{confirmation(r.sellerConfirmedAt, "seller")}</span>
                    <span className="block">{confirmation(r.buyerConfirmedAt, "buyer")}</span>
                  </td>
                  <td>
                    {r.evidence.length === 0 ? (
                      <span className="text-ink/70">{tr("noEvidence")}</span>
                    ) : (
                      <ul className="flex flex-col gap-2">
                        {r.evidence.map((e) => (
                          <li key={e.id} data-evidence={e.id} className="flex flex-wrap items-center gap-3">
                            <a href={`/${locale}/admin/dokonceni/${e.id}/evidence`} target="_blank" rel="noreferrer" className="underline hover:text-accent">
                              {tr("open")} · {fmtDate(e.createdAt, locale)}
                            </a>
                            <form action={verifyCompletionAction}>
                              <input type="hidden" name="locale" value={locale} />
                              <input type="hidden" name="dealId" value={r.dealId} />
                              <input type="hidden" name="versionId" value={e.id} />
                              <button type="submit" className={PRIMARY}>
                                {tr("verify")}
                              </button>
                            </form>
                          </li>
                        ))}
                      </ul>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
    </div>
  );
}
