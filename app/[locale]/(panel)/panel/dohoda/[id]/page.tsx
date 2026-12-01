import { randomUUID } from "node:crypto";
import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtMoney } from "@/lib/i18n/format";
import { documentLabel } from "@/lib/i18n/labels";
import { invoiceNumbers } from "@/lib/services/document-labels";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { dealStatusKey } from "@/lib/domain/deal-machine";
import { proposableDocuments, readConfirmation } from "@/lib/services/deals";
import { readHandover } from "@/lib/services/handover";
import { Badge, Card } from "@/components/ui";
import { CollectTermsFields, collectRows } from "../../_offers/collect-terms";
import { OwedRows } from "../../_offers/owed-rows";
import {
  approveDealAction,
  confirmPurchasePriceAction,
  endDealAction,
  proposeTermsAction,
  requestCancellationAction,
  runHandoverAction,
  uploadCompletionEvidenceAction,
} from "./actions";

const BUTTON = "rounded-[32px] border border-ink px-4 py-1.5 text-[13px] hover:bg-ink hover:text-paper";
const FIELD = "rounded-[5px] border border-rule bg-transparent p-2 text-sm outline-none focus:border-accent";

// The confirmation screen (A15): every term of the current deal version, from the reader's side,
// with the exact fee per payer and whether this click completes the deal. Below it, either side's
// owner may propose changed terms; any change is a new version and earlier approvals stop counting.
export default async function DealPage({ params, searchParams }: PageProps<"/[locale]/panel/dohoda/[id]">) {
  const { locale, id } = await params;
  if (!isLocale(locale)) notFound();
  const { user, org } = await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const r = await readConfirmation(user.id, org.id, id, env.APP_ENV);
  if (!r.ok) notFound();
  const s = r.screen;
  const docs = await proposableDocuments(user.id, org.id, s.channelId);
  const handover = await readHandover(user.id, org.id, s.dealId);
  const { refused, cancel, evidence } = await searchParams;
  const tr = (key: string, vars: Record<string, string | number> = {}) => t(dict, `panel.deal.${key}`, vars, locale);
  const steps = handover.ok && handover.handover ? handover.handover.steps : [];
  const waitingFor = steps.find((step) => step.status === "WAITING")?.waitingFor;
  const notice = steps.find((step) => step.key === "NOTICE" && step.status === "DONE")?.ref?.objectKey;
  // Invoice numbers only for the case owner; the counterparty reads them in the package after handover.
  const numbers = s.side === "OWNER" ? await invoiceNumbers([...s.package, ...s.documents, ...docs].map((d) => d.id)) : new Map<string, string>();
  const docLabel = (d: { id: string; docType: string; version: number }) => documentLabel(dict, locale, d, numbers.get(d.id));
  const open = s.status === "NEGOTIATING" || s.status === "AWAITING_COUNTERPARTY";
  const lapsed = s.status === "REJECTED" || s.status === "WITHDRAWN" || s.status === "EXPIRED";
  const hidden = (
    <>
      <input type="hidden" name="locale" value={locale} />
      <input type="hidden" name="channelId" value={s.channelId} />
      <input type="hidden" name="dealId" value={s.dealId} />
    </>
  );
  const row = (label: string, value: ReactNode, key: string) => (
    <div key={key} data-field={key} className="contents">
      <dt className="text-ink/70">{label}</dt>
      <dd>{value}</dd>
    </div>
  );

  return (
    <div className="flex max-w-3xl flex-col gap-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("title")}.</h1>
        <Badge tone={s.status === "AWAITING_COUNTERPARTY" ? "warning" : "default"}>{tr(`status.${dealStatusKey(s.status, s.approved.mine)}`)}</Badge>
      </div>
      {typeof refused === "string" ? (
        <Card className="border-signal-yellow">
          <p className="text-sm">{tr(refused === "STALE_VERSION" ? "stale" : "refused", { code: refused })}</p>
        </Card>
      ) : null}
      {s.status === "CANCELLED" ? (
        <Card className="border-signal-yellow">
          <p className="text-sm">{tr("cancel.cancelled")}</p>
        </Card>
      ) : null}
      {lapsed ? (
        <Card className="border-signal-yellow">
          <p className="text-sm">{tr("closed", { status: tr(`status.${s.status}`) })}</p>
        </Card>
      ) : null}

      <Card>
        <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 text-sm">
          {row(tr("version"), String(s.version.n), "version")}
          {row(tr("type"), tr(`dealType.${s.type}`), "type")}
          {row(tr("case"), `${s.case.reference} · ${tr("balance")} ${fmtMoney(s.case.balance, s.case.currency, locale)}`, "case")}
          <OwedRows owed={s.owed} currency={s.case.currency} dict={dict} locale={locale} />
          {row(tr("counterparty"), s.counterparty.legalName ? `${s.counterparty.pseudonym} · ${s.counterparty.legalName}` : s.counterparty.pseudonym, "counterparty")}
          {s.price ? row(tr("price"), fmtMoney(s.price.amount, s.price.currency, locale), "price") : null}
          {s.collection ? collectRows(s.collection, dict, locale).map(([key, label, value]) => row(label, value, key)) : null}
          {row(tr("package"), s.package.length ? s.package.map(docLabel).join(", ") : tr("none"), "package")}
          {row(
            tr("conditions"),
            <ul key="c">
              {s.conditions.map((c) => (
                <li key={c}>{tr(`condition.${c}`)}</li>
              ))}
            </ul>,
            "conditions",
          )}
          {row(tr("documents"), s.documents.length ? s.documents.map(docLabel).join(", ") : tr("none"), "documents")}
          {row(
            tr("payers"),
            <ul key="p">
              {s.payers.map((p) => (
                <li key={p.side}>
                  {tr(p.mine ? "payerMine" : "payerTheirs")}: {fmtMoney(p.amount, p.currency, locale)}
                </li>
              ))}
            </ul>,
            "payers",
          )}
        </dl>
      </Card>

      {open ? (
        <Card>
          <div className="flex flex-col gap-3 text-sm">
            <p data-completes={s.completesDeal ? "yes" : "no"}>
              {s.stale ? tr("changed") : s.approved.mine ? tr("approvedMine") : s.completesDeal ? tr("completes") : tr("firstApproval")}
            </p>
            {!s.approved.mine && !s.stale ? (
              <form action={approveDealAction}>
                {hidden}
                <input type="hidden" name="dealVersionId" value={s.version.id} />
                {/* One key per rendered screen: a double click or a resend is the same confirmation (A16). */}
                <input type="hidden" name="idempotencyKey" value={randomUUID()} />
                <button type="submit" className={BUTTON}>
                  {tr(s.completesDeal ? "confirm" : "approve", { n: s.version.n })}
                </button>
              </form>
            ) : null}
          </div>
        </Card>
      ) : null}

      {open ? (
        <Card>
          {/* Before agreement either side may reject; withdrawing is the current version's proposer's (A17). */}
          <form action={endDealAction} className="flex flex-wrap items-center gap-3 text-sm">
            {hidden}
            <span className="text-ink/70">{tr("end")}</span>
            <button type="submit" name="to" value="REJECTED" className={BUTTON}>
              {tr("reject")}
            </button>
            {s.proposedByMe ? (
              <button type="submit" name="to" value="WITHDRAWN" className={BUTTON}>
                {tr("withdraw")}
              </button>
            ) : null}
          </form>
        </Card>
      ) : null}

      {open ? (
        <Card>
          <form action={proposeTermsAction} className="flex flex-col gap-3 text-sm">
            {hidden}
            <h2 className="font-display text-2xl font-medium">{tr("change")}</h2>
            <p className="text-ink/70">{tr("changeNote")}</p>
            {s.type === "SELL" ? (
              <label className="flex flex-col text-[12px]">
                {tr("price")}
                <input name="price" type="number" min="1" step="0.01" defaultValue={s.price?.amount} className={FIELD} />
              </label>
            ) : (
              <CollectTermsFields dict={dict} locale={locale} value={s.collection} />
            )}
            <input type="hidden" name="currency" value={s.price?.currency ?? "CZK"} />
            {docs.length > 0 ? (
              (["packageDocVersionIds", "documentVersionIds"] as const).map((name) => (
                <fieldset key={name} className="flex flex-col gap-1">
                  <legend className="text-[12px]">{tr(name === "packageDocVersionIds" ? "package" : "documents")}</legend>
                  {docs.map((d) => (
                    <label key={d.id} className="flex items-center gap-2">
                      <input type="checkbox" name={name} value={d.id} defaultChecked={(name === "packageDocVersionIds" ? s.package : s.documents).some((x) => x.id === d.id)} />
                      {docLabel(d)}
                    </label>
                  ))}
                </fieldset>
              ))
            ) : (
              // The counterparty cannot pick the owner's documents: it keeps the current lists.
              <>
                {s.package.map((d) => (
                  <input key={`p${d.id}`} type="hidden" name="packageDocVersionIds" value={d.id} />
                ))}
                {s.documents.map((d) => (
                  <input key={`d${d.id}`} type="hidden" name="documentVersionIds" value={d.id} />
                ))}
              </>
            )}
            <button type="submit" className={`${BUTTON} self-start`}>
              {tr("propose")}
            </button>
          </form>
        </Card>
      ) : null}

      {s.status === "AGREED" || s.status === "HANDING_OVER" || s.status === "HANDED_OVER" ? (
        <Card>
          {/* U3 (A18): the steps of the handover; a failing step stops it with the error until "Zopakovat". */}
          <div className="flex flex-col gap-3 text-sm" data-handover={handover.ok ? (handover.handover?.status ?? "NONE") : "NONE"}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="font-display text-2xl font-medium">{tr("handover.title")}</h2>
              {handover.ok && handover.handover ? (
                <Badge tone={handover.handover.status === "BLOCKED" ? "warning" : "default"}>{tr(`handover.status.${handover.handover.status}`)}</Badge>
              ) : null}
            </div>
            {handover.ok && handover.handover ? (
              <>
                <ol className="flex flex-col gap-1">
                  {handover.handover.steps.map((step) => (
                    <li key={step.key} data-step={step.key} data-step-status={step.status}>
                      {tr(`handover.step.${step.key}`)}:{" "}
                      {tr(`handover.stepStatus.${step.status}`, { what: step.waitingFor ? tr(`handover.waiting.${step.waitingFor}`) : "" })}
                    </li>
                  ))}
                </ol>
                {handover.handover.lastError ? <p className="text-signal">{tr("handover.error", { error: handover.handover.lastError })}</p> : null}
                {waitingFor === "PURCHASE_PRICE_CONFIRMATION" && s.price ? (
                  // SELL (D03): each side confirms the recorded price once; the platform never takes the payment.
                  <form action={confirmPurchasePriceAction} data-sell="confirm-price">
                    {hidden}
                    <button type="submit" className={BUTTON}>
                      {tr("handover.confirmPrice", { price: fmtMoney(s.price.amount, s.price.currency, locale) })}
                    </button>
                  </form>
                ) : null}
                {waitingFor === "COMPLETION_EVIDENCE" ? (
                  <form action={uploadCompletionEvidenceAction} className="flex flex-col gap-2" data-sell="completion-evidence">
                    {hidden}
                    <p className="text-ink/70">{tr(evidence === "UPLOADED" ? "handover.evidenceUploaded" : "handover.evidenceNote")}</p>
                    <input type="file" name="file" required accept="application/pdf,image/png,image/jpeg" aria-label={tr("handover.evidenceUpload")} />
                    <button type="submit" className={`${BUTTON} self-start`}>
                      {tr("handover.evidenceUpload")}
                    </button>
                  </form>
                ) : null}
                {notice && s.side === "COUNTERPARTY" ? (
                  // The new owner sends the debtor notice of assignment (spec §11); the app never sends it.
                  <a href={`/api/files/${notice}`} target="_blank" rel="noreferrer" className="underline hover:text-accent" data-sell="notice">
                    {tr("handover.notice")}
                  </a>
                ) : null}
              </>
            ) : (
              <p className="text-ink/70">{tr("handover.notStarted")}</p>
            )}
            {handover.ok && handover.handover?.status !== "DONE" ? (
              <>
                <p className="text-ink/70">{tr("handover.rightsNote")}</p>
                <form action={runHandoverAction}>
                  {hidden}
                  <button type="submit" className={BUTTON}>
                    {tr(handover.handover?.status === "BLOCKED" ? "handover.retry" : "handover.continue")}
                  </button>
                </form>
              </>
            ) : null}
          </div>
        </Card>
      ) : null}

      {s.status === "AGREED" || s.status === "HANDING_OVER" ? (
        <Card>
          {/* After agreement only support cancels, with a reason (A19, Config.d7); the fee charge stays, a change is a correction. */}
          <form action={requestCancellationAction} className="flex flex-col gap-3 text-sm" data-cancel={cancel === "REQUESTED" ? "REQUESTED" : "NONE"}>
            {hidden}
            <h2 className="font-display text-2xl font-medium">{tr("cancel.title")}</h2>
            <p className="text-ink/70">{tr(cancel === "REQUESTED" ? "cancel.requested" : "cancel.note")}</p>
            <textarea name="reason" required aria-label={tr("cancel.reason")} placeholder={tr("cancel.reason")} className={FIELD} />
            <button type="submit" className={`${BUTTON} self-start`}>
              {tr("cancel.submit")}
            </button>
          </form>
        </Card>
      ) : null}

      <a href={`/${locale}/panel/kanal/${s.channelId}`} className="text-[13px] underline hover:text-accent">
        {tr("backToChannel")}
      </a>
    </div>
  );
}
