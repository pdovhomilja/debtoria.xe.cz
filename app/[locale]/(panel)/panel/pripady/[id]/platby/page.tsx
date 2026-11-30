import { notFound } from "next/navigation";
import { t } from "@/lib/i18n/t";
import { fmtDate, fmtMoney } from "@/lib/i18n/format";
import { requireCreditorOrg } from "@/lib/authz";
import { readBalance } from "@/lib/services/debtor-payments";
import { readInterest } from "@/lib/services/interest";
import { debtorActivity } from "@/lib/services/debtor";
import { guard } from "@/lib/services/guard";
import { Card, Table } from "@/components/ui";
import { CardShell, openCard } from "../card-shell";
import { BUTTON, FIELD } from "../../../spravovat/novy/form";
import { recordPaymentAction, setAllocationModeAction, setInterestSettingsAction, setPayeeIbanAction } from "./actions";

const RESULTS = ["RECORDED", "MODE_SET", "INTEREST_SET", "PAYEE_SET", "INVALID_IBAN", "DUPLICATE", "INVALID", "CASE_CLOSED"];
const day = (d: string) => new Date(`${d}T00:00:00Z`);
const kc = (h: number) => (h / 100).toFixed(2);

// Platby: the balance (principal, interest, costs outstanding) in the § 1932 order, the debtor payments
// and, for the owner or a mandated agency, the form to record one from the bank statement (B04).
export default async function CasePaymentsPage({ params, searchParams }: PageProps<"/[locale]/panel/pripady/[id]/platby">) {
  const { locale, dict, card } = await openCard(params);
  const { user } = await requireCreditorOrg();
  const loaded = await readBalance(user.id, card.overview.id);
  if (!loaded.ok && loaded.code !== "MISSING_REPO_RATE") notFound();
  const b = loaded.ok ? loaded.value : null;
  const interest = await readInterest(user.id, card.overview.id);
  if (!interest.ok) notFound();
  const iv = interest.value;
  const portal = await debtorActivity(user.id, card.overview.id);
  const canRecord = (await guard(user.id, "payment.record", { kind: "case", caseId: card.overview.id })).ok;
  const sp = await searchParams;
  const result = typeof sp.result === "string" ? (RESULTS.includes(sp.result) ? sp.result : "FORBIDDEN") : null;
  const tr = (k: string) => t(dict, `panel.card.payments.${k}`, {}, locale);
  const money = (v: string) => fmtMoney(v, card.overview.currency, locale);
  const ti = (k: string, vars: Record<string, string | number> = {}) => t(dict, `panel.card.payments.interest.${k}`, vars, locale);
  const rate = (v: string) => `${new Intl.NumberFormat(locale, { minimumFractionDigits: 2 }).format(Number(v))} %`;
  const showItems = iv.mode !== "NONE" || iv.result.items.some((i) => i.costs > 0);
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
          {b ? (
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
          ) : (
            <p className="text-sm text-signal">
              {iv.result.ok ? null : ti("missingBalance", { dates: iv.result.dates.map((d) => fmtDate(day(d), locale)).join(", ") })}
            </p>
          )}
          <p className="mt-4 text-sm">
            {tr("order.label")}: {tr(`order.${b?.order ?? (card.overview.debtorKind)}`)}
            {b?.reason ? ` (${b.reason})` : null}
          </p>
        </Card>

        <section className="flex flex-col gap-3">
          <h2 className="text-lg">{ti("title")}</h2>
          <p className="text-sm">
            {ti("mode.label")}: {ti(`mode.${iv.mode}`)}
            {iv.contractual ? ` ${rate(iv.contractual.ratePct)} (${iv.contractual.source})` : null}
          </p>
          {showItems ? (
            <>
              <p className="text-sm text-ink/70">{ti("asOf", { date: fmtDate(day(iv.asOf), locale), basis: iv.result.basis })}</p>
              <div className="overflow-x-auto">
                <Table>
                  <thead>
                    <tr>
                      <th>{ti("item")}</th>
                      <th>{ti("principal")}</th>
                      <th>{ti("delayFrom")}</th>
                      <th>{ti("days")}</th>
                      <th>{ti("rate")}</th>
                      <th>{ti("formula")}</th>
                      <th>{ti("amount")}</th>
                      <th>{ti("costs")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {iv.result.items.map((i) => (
                      <tr key={i.itemId}>
                        <td className="font-mono">{i.sourceId ?? "—"}</td>
                        <td className="font-mono">{money(kc(i.principal))}</td>
                        <td className="font-mono">{i.delayFrom ? fmtDate(day(i.delayFrom), locale) : "—"}</td>
                        <td className="font-mono">{i.days || ti("notDue")}</td>
                        <td>
                          {i.missingRate ? (
                            <span className="text-signal">{ti("missing", { date: fmtDate(day(i.missingRate), locale) })}</span>
                          ) : i.rate ? (
                            <>
                              <span className="font-mono">{rate(i.rate.ratePct)}</span>
                              {i.rate.repoPct ? <span className="block text-xs text-ink/70">{ti("repo", { repo: rate(i.rate.repoPct) })}</span> : null}
                              {i.rate.source.startsWith("http") ? (
                                <a href={i.rate.source} target="_blank" rel="noreferrer" className="block text-xs underline hover:text-accent">
                                  {ti("source")}: {i.rate.source}
                                </a>
                              ) : (
                                <span className="block text-xs text-ink/70">
                                  {ti("source")}: {i.rate.source}
                                </span>
                              )}
                            </>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="font-mono text-xs">
                          {i.rate && !i.missingRate && i.segments.length > 0
                            ? i.segments.map((sg) => `${money(kc(sg.principal))} × ${rate(i.rate!.ratePct)} × ${sg.days} / ${iv.result.basis}`).join(" + ")
                            : "—"}
                        </td>
                        <td className="font-mono">{i.missingRate ? "—" : money(kc(i.interest))}</td>
                        <td className="font-mono">{money(kc(i.costs))}</td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </div>
            </>
          ) : null}
          <p className="text-xs text-ink/70">{ti("choice")}</p>
        </section>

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

        {canRecord ? (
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
                <input type="radio" name="mode" value="STATUTORY" defaultChecked={b?.order !== "PRINCIPAL_ONLY"} />
                {tr(`order.${card.overview.debtorKind}`)}
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="radio" name="mode" value="PRINCIPAL_ONLY" defaultChecked={b?.order === "PRINCIPAL_ONLY"} />
                {tr("order.PRINCIPAL_ONLY")}
              </label>
              <label className="flex flex-col gap-2 text-sm">
                {tr("order.reason")}
                <input name="reason" maxLength={500} defaultValue={b?.reason ?? ""} className={FIELD} />
              </label>
              <button type="submit" className={BUTTON}>
                {tr("order.submit")}
              </button>
            </form>

            <form action={setPayeeIbanAction} className="flex flex-col gap-4">
              <h2 className="text-lg">{tr("payee.title")}</h2>
              {hidden}
              <label className="flex flex-col gap-2 text-sm">
                {tr("payee.iban")}
                <input name="iban" required maxLength={42} defaultValue={portal.ok ? (portal.value.payeeIban ?? "") : ""} className={`${FIELD} font-mono`} />
              </label>
              <p className="text-xs text-ink/70">{tr("payee.hint")}</p>
              <button type="submit" className={BUTTON}>
                {tr("payee.submit")}
              </button>
            </form>

            <form action={setInterestSettingsAction} className="flex flex-col gap-4">
              <h2 className="text-lg">{ti("settings.title")}</h2>
              {hidden}
              {(["NONE", "STATUTORY", "CONTRACTUAL"] as const).map((m) => (
                <label key={m} className="flex items-center gap-2 text-sm">
                  <input type="radio" name="interestMode" value={m} defaultChecked={iv.mode === m} />
                  {ti(`mode.${m}`)}
                </label>
              ))}
              <label className="flex flex-col gap-2 text-sm">
                {ti("settings.ratePct")}
                <input name="ratePct" inputMode="decimal" defaultValue={iv.contractual?.ratePct ?? ""} className={FIELD} />
              </label>
              <label className="flex flex-col gap-2 text-sm">
                {ti("settings.source")}
                <input name="source" maxLength={200} defaultValue={iv.contractual?.source ?? ""} className={FIELD} />
              </label>
              {card.overview.debtorKind === "BUSINESS" ? (
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" name="recoveryCosts" defaultChecked={iv.recoveryCosts} />
                  {ti("settings.recoveryCosts")}
                </label>
              ) : null}
              <button type="submit" className={BUTTON}>
                {ti("settings.submit")}
              </button>
            </form>
          </>
        ) : null}
      </div>
    </CardShell>
  );
}
