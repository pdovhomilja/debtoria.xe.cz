import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import QRCode from "qrcode";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { documentLabel } from "@/lib/i18n/labels";
import { fmtDate, fmtMoney } from "@/lib/i18n/format";
import { DEBTOR_GRANT_COOKIE, debtorDocuments, hasDebtorGrant, readDebtorLetter } from "@/lib/services/debtor";
import { Card, Table } from "@/components/ui";
import { disputeAction, instalmentsAction, notifyPaymentAction, sendOtpAction, verifyOtpAction } from "./actions";

const RESULTS = [
  "NOTICE_RECORDED", "NOTHING_DUE", "OTP_SENT", "NO_EMAIL", "TOO_MANY", "SEND_FAILED", "OTP_VERIFIED", "EXPIRED",
  "LOCKED", "WRONG_CODE", "INSTALMENTS_REQUESTED", "DISPUTED", "OTP_REQUIRED", "INVALID", "NOT_FOUND",
];
const BUTTON = "inline-flex items-center gap-3 self-start rounded-[32px] border border-ink px-5 py-2 text-[13px] transition-colors hover:bg-ink hover:text-paper";
const PRIMARY = "inline-flex items-center gap-3 self-start rounded-[32px] bg-accent px-5 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover";
const FIELD = "w-full border-b border-rule bg-transparent pb-2 outline-none focus:border-accent";
const LABEL = "text-[11px] uppercase tracking-[0.14em] text-ink/70";
const day = (d: string) => new Date(`${d}T00:00:00Z`);

// The debtor page (B10, T33): only what the letter shows (creditor, reference, invoices, amount due) and
// the payee's payment instructions with QR Platba. No offer, channel, note or other party ever appears.
// An unknown, altered or superseded token is a 404.
export default async function DebtorPortalPage({ params, searchParams }: PageProps<"/[locale]/d/[token]">) {
  const { locale, token } = await params;
  if (!isLocale(locale)) notFound();
  const letter = await readDebtorLetter(token);
  if (!letter) notFound();

  const sp = await searchParams;
  const result = typeof sp.result === "string" && RESULTS.includes(sp.result) ? sp.result : null;
  const dict = await getDictionary(locale);
  const tr = (k: string, vars: Record<string, string | number> = {}) => t(dict, `debtor.${k}`, vars, locale);
  const money = (v: string) => fmtMoney(v, letter.currency, locale);
  const grant = (await cookies()).get(DEBTOR_GRANT_COOKIE)?.value;
  const granted = await hasDebtorGrant(token, grant);
  const docs = granted ? await debtorDocuments(token, grant) : null;
  const qr = letter.payment ? await QRCode.toString(letter.payment.spayd, { type: "svg", margin: 1 }) : null;
  const hidden = (
    <>
      <input type="hidden" name="token" value={token} />
      <input type="hidden" name="locale" value={locale} />
    </>
  );

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(32px,4.5vw,56px)] font-medium leading-[0.95] tracking-[-0.02em]">
        {tr("title", { reference: letter.reference })}
      </h1>

      {result ? <p className="border-b border-rule pb-3 text-sm">{tr(`result.${result}`)}</p> : null}
      {letter.disputed ? <p className="text-sm text-signal">{tr("disputed")}</p> : null}

      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-8 gap-y-3 text-sm">
        <dt className={LABEL}>{tr("creditor")}</dt>
        <dd>{letter.creditorName}</dd>
        <dt className={LABEL}>{tr("reference")}</dt>
        <dd className="font-mono">{letter.reference}</dd>
      </dl>

      <section className="flex flex-col gap-3">
        <h2 className="text-lg">{tr("items.title")}</h2>
        <Table>
          <thead>
            <tr>
              <th>{tr("items.invoice")}</th>
              <th>{tr("items.dueDate")}</th>
              <th>{tr("items.principal")}</th>
            </tr>
          </thead>
          <tbody>
            {letter.items.map((i, n) => (
              <tr key={n}>
                <td className="font-mono">{i.sourceId ?? letter.reference}</td>
                <td className="font-mono">{i.dueDate ? fmtDate(day(i.dueDate), locale) : "—"}</td>
                <td className="font-mono">{money(i.principal)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
        <p className={LABEL}>{tr("total")}</p>
        <p className="font-mono text-[clamp(28px,4vw,48px)] leading-none">{letter.total === null ? "—" : money(letter.total)}</p>
        {letter.total === null ? <p className="text-sm text-ink/70">{tr("noTotal")}</p> : null}
      </section>

      {letter.total !== "0.00" && letter.total !== null ? (
        <Card>
          <h2 className="mb-4 text-lg">{tr("pay.title")}</h2>
          {letter.payment ? (
            <div className="flex flex-wrap items-start gap-8">
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-8 gap-y-3 text-sm">
                <dt className={LABEL}>{tr("pay.account")}</dt>
                <dd className="font-mono">{letter.payment.iban.replace(/\s+/g, "").replace(/(.{4})(?=.)/g, "$1 ")}</dd>
                <dt className={LABEL}>{tr("pay.vs")}</dt>
                <dd className="font-mono">{letter.payment.vs ?? "—"}</dd>
                <dt className={LABEL}>{tr("pay.amount")}</dt>
                <dd className="font-mono">{money(letter.payment.amount)}</dd>
              </dl>
              <figure className="w-40">
                <div dangerouslySetInnerHTML={{ __html: qr! }} />
                <figcaption className="mt-2 text-xs text-ink/70">{tr("pay.qr")}</figcaption>
              </figure>
            </div>
          ) : (
            <p className="text-sm">{tr("pay.noAccount")}</p>
          )}
          <p className="mt-4 text-sm text-ink/70">{tr("pay.direct")}</p>
          <form action={notifyPaymentAction} className="mt-4 flex flex-col gap-2">
            {hidden}
            <button type="submit" className={PRIMARY}>{tr("pay.notice")}</button>
            <span className="text-xs text-ink/70">{tr("pay.noticeHint")}</span>
          </form>
        </Card>
      ) : null}

      <section className="flex flex-col gap-6">
        <h2 className="text-lg">{tr("otp.title")}</h2>
        {granted ? (
          <>
            <form action={instalmentsAction} className="flex flex-col gap-4">
              {hidden}
              <h3 className="font-medium">{tr("instalments.title")}</h3>
              <label className="flex flex-col gap-2">
                <span className={LABEL}>{tr("instalments.count")}</span>
                <input type="number" name="instalments" min={2} max={24} required className={FIELD} />
              </label>
              <label className="flex flex-col gap-2">
                <span className={LABEL}>{tr("instalments.message")}</span>
                <textarea name="message" required rows={3} maxLength={2000} className={FIELD} />
              </label>
              <button type="submit" className={BUTTON}>{tr("instalments.submit")}</button>
            </form>
            <form action={disputeAction} className="flex flex-col gap-4">
              {hidden}
              <h3 className="font-medium">{tr("dispute.title")}</h3>
              <label className="flex flex-col gap-2">
                <span className={LABEL}>{tr("dispute.message")}</span>
                <textarea name="message" required rows={3} maxLength={2000} className={FIELD} />
              </label>
              <button type="submit" className={BUTTON}>{tr("dispute.submit")}</button>
            </form>
            <div className="flex flex-col gap-2">
              <h3 className="font-medium">{tr("documents.title")}</h3>
              {docs?.ok && docs.value.length > 0 ? (
                <ul className="text-sm">
                  {docs.value.map((d) => (
                    <li key={d.id} className="border-b border-rule py-2">
                      <a href={`/${locale}/d/${token}/dokument/${d.id}`} className="underline hover:text-accent">
                        {documentLabel(dict, locale, d)}
                      </a>{" "}
                      <span className="text-ink/70">{tr("documents.sentAt", { date: fmtDate(d.sentAt, locale) })}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-ink/70">{tr("documents.empty")}</p>
              )}
            </div>
          </>
        ) : letter.canVerify ? (
          <>
            <p className="text-sm">{tr("otp.body")}</p>
            <form action={sendOtpAction}>
              {hidden}
              <button type="submit" className={BUTTON}>{tr("otp.send")}</button>
            </form>
            <form action={verifyOtpAction} className="flex flex-col gap-4">
              {hidden}
              <label className="flex flex-col gap-2">
                <span className={LABEL}>{tr("otp.code")}</span>
                <input name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" required className={`${FIELD} font-mono`} />
              </label>
              <button type="submit" className={BUTTON}>{tr("otp.verify")}</button>
            </form>
          </>
        ) : (
          <p className="text-sm">{tr("otp.noEmail")}</p>
        )}
      </section>
    </div>
  );
}
