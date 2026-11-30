import { randomUUID } from "node:crypto";
import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDate, fmtMoney } from "@/lib/i18n/format";
import { requireRole } from "@/lib/authz";
import { cancellationQueue } from "@/lib/services/corrections";
import { Card, Table } from "@/components/ui";
import { decideCancellationAction } from "./actions";

const FIELD = "w-full min-w-32 rounded-[5px] border border-rule bg-transparent p-2 text-sm outline-none focus:border-accent";
const PRIMARY =
  "inline-flex items-center gap-3 rounded-[32px] bg-accent px-4 py-1.5 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover";
const DANGER =
  "inline-flex items-center gap-3 rounded-[32px] border border-signal px-4 py-1.5 text-[13px] text-signal transition-colors hover:bg-signal hover:text-white";

// Cancellation requests after agreement (A19, Config.d7): support cancels the deal or rejects the
// request, always with a reason. A changed fee is written as a correction; the original charge stays.
export default async function AdminCancellationsPage({ params, searchParams }: PageProps<"/[locale]/admin/storna">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  await requireRole("ADMIN", "SUPPORT");
  const dict = await getDictionary(locale);
  const tr = (key: string, vars: Record<string, string | number> = {}) => t(dict, `admin.cancellations.${key}`, vars, locale);
  const rows = await cancellationQueue();
  const refused = (await searchParams).refused;

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("title")}.</h1>
      <p className="max-w-2xl text-sm text-ink/70">{tr("intro")}</p>
      {typeof refused === "string" ? (
        <Card className="border-signal-yellow">
          <p className="text-sm">{tr("refused", { code: refused })}</p>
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
                <th>{tr("requestedBy")}</th>
                <th>{tr("reason")}</th>
                <th>{tr("decision")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} data-request={r.id}>
                  <td>
                    {r.deal.offer.case.reference}
                    <span className="block font-mono text-xs text-ink/60">
                      {t(dict, `panel.deal.dealType.${r.deal.offer.type}`, {}, locale)} · {t(dict, `panel.deal.status.${r.deal.status}`, {}, locale)}
                    </span>
                  </td>
                  <td>
                    {r.requestedByOrg?.legalName}
                    <span className="block font-mono text-xs text-ink/60">
                      {r.requestedBy?.email} · {fmtDate(r.createdAt, locale)}
                    </span>
                  </td>
                  <td className="max-w-xs">{r.reason}</td>
                  <td>
                    <form action={decideCancellationAction} className="flex flex-col gap-2">
                      <input type="hidden" name="id" value={r.id} />
                      <input type="hidden" name="locale" value={locale} />
                      {/* One key per rendered form: a double click or a resend is the same decision. */}
                      <input type="hidden" name="idempotencyKey" value={randomUUID()} />
                      {r.charges.map((c) => (
                        <label key={c.id} className="flex flex-col text-[12px]">
                          {tr("fee", { payer: c.payerOrg.legalName, amount: fmtMoney(c.amount.toString(), c.currency, locale) })}
                          <input name={`fee:${c.id}`} type="number" min="0" max={c.amount.toString()} step="0.01" defaultValue={c.amount.toString()} className={FIELD} />
                        </label>
                      ))}
                      <textarea name="reason" required aria-label={tr("decisionReason")} placeholder={tr("decisionReason")} className={FIELD} />
                      <div className="flex gap-2">
                        <button type="submit" name="decision" value="CANCEL" className={DANGER}>
                          {tr("cancel")}
                        </button>
                        <button type="submit" name="decision" value="REJECT" className={PRIMARY}>
                          {tr("reject")}
                        </button>
                      </div>
                    </form>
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
