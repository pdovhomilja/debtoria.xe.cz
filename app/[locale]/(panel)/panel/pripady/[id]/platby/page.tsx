import { notFound } from "next/navigation";
import { t } from "@/lib/i18n/t";
import { fmtDate, fmtMoney } from "@/lib/i18n/format";
import { requireCreditorOrg } from "@/lib/authz";
import { readBalance } from "@/lib/services/debtor-payments";
import { Card, Table } from "@/components/ui";
import { CardShell, openCard } from "../card-shell";
import { BUTTON, FIELD } from "../../../spravovat/novy/form";
import { recordPaymentAction, setAllocationModeAction } from "./actions";

const RESULTS = ["RECORDED", "MODE_SET", "DUPLICATE", "INVALID", "CASE_CLOSED"];

// Platby: the balance (principal, interest, costs outstanding) in the § 1932 order, the debtor payments
// and, for the owner or a mandated agency, the form to record one from the bank statement (B04).
export default async function CasePaymentsPage({ params, searchParams }: PageProps<"/[locale]/panel/pripady/[id]/platby">) {
  const { locale, dict, card } = await openCard(params);
  const { user } = await requireCreditorOrg();
  const loaded = await readBalance(user.id, card.overview.id);
  if (!loaded.ok) notFound();
  const b = loaded.value;
  const sp = await searchParams;
  const result = typeof sp.result === "string" ? (RESULTS.includes(sp.result) ? sp.result : "FORBIDDEN") : null;
  const tr = (k: string) => t(dict, `panel.card.payments.${k}`, {}, locale);
  const money = (v: string) => fmtMoney(v, card.overview.currency, locale);
  const hidden = (
    <>
      <input type="hidden" name="locale" value={locale} />
      <input type="hidden" name="caseId" value={card.overview.id} />
    </>
  );

  return (
    <CardShell locale={locale} dict={dict} card={card} tab="payments">
      <div className="flex flex-col gap-8">
        {result ? <p className="text-sm">{tr(`result.${result}`)}</p> : null}

        <Card>
          <dl className="grid grid-cols-[auto_1fr] gap-x-8 gap-y-2 text-sm">
            {(["principal", "lateInterest", "interest", "costs"] as const).map((k) => (
              <div key={k} className="contents">
                <dt>{tr(`balance.${k}`)}</dt>
                <dd className="font-mono">{money(b[k])}</dd>
              </div>
            ))}
            <dt className="font-medium">{tr("balance.total")}</dt>
            <dd className="font-mono font-medium">{money(b.total)}</dd>
            {b.overpaid !== "0.00" ? (
              <>
                <dt>{tr("balance.overpaid")}</dt>
                <dd className="font-mono">{money(b.overpaid)}</dd>
              </>
            ) : null}
          </dl>
          <p className="mt-4 text-sm">
            {tr("order.label")}: {tr(`order.${b.order}`)}
            {b.reason ? ` (${b.reason})` : null}
          </p>
          <p className="mt-2 text-sm text-ink/70">{tr("interestPending")}</p>
        </Card>

        {card.payments.length === 0 ? (
          <p className="py-3 text-sm text-ink/70">{tr("empty")}</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr>
                  <th>{tr("amount")}</th>
                  <th>{tr("externalRef")}</th>
                  <th>{tr("method")}</th>
                  <th>{tr("status")}</th>
                  <th>{tr("receivedAt")}</th>
                </tr>
              </thead>
              <tbody>
                {card.payments.map((p) => (
                  <tr key={p.id}>
                    <td className="font-mono">{fmtMoney(p.amount, p.currency, locale)}</td>
                    <td className="font-mono">{p.externalRef ?? "—"}</td>
                    <td>{p.method}</td>
                    <td>{tr(`statusLabel.${p.status}`)}</td>
                    <td className="font-mono">{p.receivedAt ? fmtDate(p.receivedAt, locale) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}

        {b.canRecord ? (
          <>
            <form action={recordPaymentAction} className="flex flex-col gap-4">
              <h2 className="text-lg">{tr("record.title")}</h2>
              {hidden}
              <label className="flex flex-col gap-2 text-sm">
                {tr("record.paidOn")}
                <input type="date" name="paidOn" required className={FIELD} />
              </label>
              <label className="flex flex-col gap-2 text-sm">
                {tr("amount")} ({card.overview.currency})
                <input name="amount" required inputMode="decimal" className={FIELD} />
              </label>
              <label className="flex flex-col gap-2 text-sm">
                {tr("externalRef")}
                <input name="externalRef" required maxLength={140} className={FIELD} />
              </label>
              <button type="submit" className={BUTTON}>
                {tr("record.submit")}
              </button>
            </form>

            <form action={setAllocationModeAction} className="flex flex-col gap-4">
              <h2 className="text-lg">{tr("order.title")}</h2>
              {hidden}
              <label className="flex items-center gap-2 text-sm">
                <input type="radio" name="mode" value="STATUTORY" defaultChecked={b.order !== "PRINCIPAL_ONLY"} />
                {tr(`order.${card.overview.debtorKind}`)}
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="radio" name="mode" value="PRINCIPAL_ONLY" defaultChecked={b.order === "PRINCIPAL_ONLY"} />
                {tr("order.PRINCIPAL_ONLY")}
              </label>
              <label className="flex flex-col gap-2 text-sm">
                {tr("order.reason")}
                <input name="reason" maxLength={500} defaultValue={b.reason ?? ""} className={FIELD} />
              </label>
              <button type="submit" className={BUTTON}>
                {tr("order.submit")}
              </button>
            </form>
          </>
        ) : null}
      </div>
    </CardShell>
  );
}
