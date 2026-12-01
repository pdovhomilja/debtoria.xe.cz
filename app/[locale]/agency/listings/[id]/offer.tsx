import type { Locale } from "@/lib/i18n/locales";
import { t, type Dict } from "@/lib/i18n/t";
import { fmtMoney } from "@/lib/i18n/format";
import type { OfferView } from "@/lib/domain/offer-projection";
import { dealStatusKey } from "@/lib/domain/deal-machine";
import { randomUUID } from "node:crypto";
import Link from "next/link";
import type { ConfirmationScreen, ownProposal } from "@/lib/services/deals";
import type { HandoverResult } from "@/lib/services/handover";
import { Badge, Card } from "@/components/ui";
import { Summary } from "@/app/[locale]/(panel)/panel/_offers/offer-pages";
import { CollectTermsFields, collectRows } from "@/app/[locale]/(panel)/panel/_offers/collect-terms";
import { OwedRows } from "@/app/[locale]/(panel)/panel/_offers/owed-rows";
import { approveOnOfferAction, proposeOnOfferAction } from "./actions";

const BUTTON = "rounded-[32px] border border-ink px-4 py-1.5 text-[13px] hover:bg-ink hover:text-paper";

// A COLLECT offer on the agency's side (C02): the U0 summary, the agency's current proposal and the
// form that proposes (or changes) its terms in its channel. C03: the approval or final confirmation of
// the current version, then the handover's status and the way to the case it took over.
export function AgencyOffer({
  offer,
  proposal,
  confirmation,
  handover,
  refused,
  dict,
  locale,
}: {
  offer: OfferView;
  proposal: Awaited<ReturnType<typeof ownProposal>>;
  confirmation: ConfirmationScreen | null;
  handover: HandoverResult | null;
  refused?: string;
  dict: Dict;
  locale: Locale;
}) {
  const tr = (key: string, vars: Record<string, string | number> = {}) => t(dict, `agency.offer.${key}`, vars, locale);
  const open = !proposal || proposal.status === "NEGOTIATING" || proposal.status === "AWAITING_COUNTERPARTY";
  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("title")}.</h1>
      <Card>
        <Summary offer={offer} dict={dict} locale={locale} />
      </Card>
      {refused ? (
        <Card className="border-signal-yellow">
          <p className="text-sm">{tr("refused", { code: refused })}</p>
        </Card>
      ) : null}
      {proposal ? (
        <Card>
          <div className="mb-3 flex items-center justify-between gap-3">
            <span className="text-[11px] uppercase tracking-[0.14em] text-ink/70">{tr("current")}</span>
            <Badge tone={proposal.status === "AWAITING_COUNTERPARTY" ? "warning" : "default"}>{t(dict, `panel.deal.status.${dealStatusKey(proposal.status, confirmation?.approved.mine ?? true)}`, {}, locale)}</Badge>
          </div>
          <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1 text-sm">
            {[["version", tr("version"), String(proposal.n)] as const, ...(proposal.collection ? collectRows(proposal.collection, dict, locale) : [])].map(([key, label, value]) => (
              <div key={key} data-field={key} className="contents">
                <dt className="text-ink/70">{label}</dt>
                <dd className="font-mono">{value}</dd>
              </div>
            ))}
          </dl>
        </Card>
      ) : null}
      {open && confirmation ? (
        <Card>
          <div className="flex flex-col gap-3 text-sm">
            {/* The Debtoria fee of this version, the one the agency's confirmation makes due (U05). */}
            <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-1">
              <div data-field="payers" className="contents">
                <dt className="text-ink/70">{t(dict, "panel.deal.payers", {}, locale)}</dt>
                <dd className="font-mono">
                  {confirmation.payers.length
                    ? confirmation.payers.map((p) => `${t(dict, `panel.deal.${p.mine ? "payerMine" : "payerTheirs"}`, {}, locale)}: ${fmtMoney(p.amount, p.currency, locale)}`).join(" · ")
                    : t(dict, "panel.deal.none", {}, locale)}
                </dd>
              </div>
              <OwedRows owed={confirmation.owed} currency={confirmation.case.currency} dict={dict} locale={locale} />
            </dl>
            <p data-completes={confirmation.completesDeal ? "yes" : "no"}>
              {t(dict, `panel.deal.${confirmation.stale ? "changed" : confirmation.approved.mine ? "approvedMine" : confirmation.completesDeal ? "completes" : "firstApproval"}`, {}, locale)}
            </p>
            {!confirmation.approved.mine && !confirmation.stale ? (
              <form action={approveOnOfferAction}>
                <input type="hidden" name="locale" value={locale} />
                <input type="hidden" name="offerId" value={offer.id} />
                <input type="hidden" name="dealId" value={confirmation.dealId} />
                <input type="hidden" name="channelId" value={confirmation.channelId} />
                <input type="hidden" name="dealVersionId" value={confirmation.version.id} />
                {/* One key per rendered screen: a double click or a resend is the same confirmation (A16). */}
                <input type="hidden" name="idempotencyKey" value={randomUUID()} />
                <button type="submit" className={BUTTON}>
                  {t(dict, `panel.deal.${confirmation.completesDeal ? "confirm" : "approve"}`, { n: confirmation.version.n }, locale)}
                </button>
              </form>
            ) : null}
          </div>
        </Card>
      ) : null}
      {handover ? (
        <Card>
          <div className="flex flex-col gap-2 text-sm" data-handover={handover.status}>
            <div className="flex items-center justify-between gap-3">
              <span className="text-[11px] uppercase tracking-[0.14em] text-ink/70">{tr("handover")}</span>
              <Badge tone={handover.status === "BLOCKED" ? "warning" : "default"}>{t(dict, `panel.deal.handover.status.${handover.status}`, {}, locale)}</Badge>
            </div>
            {confirmation?.counterparty.legalName ? (
              // After U3 the agency sees the creditor's legal name on its deal (U06).
              <dl className="grid grid-cols-[max-content_1fr] gap-x-6">
                <div data-field="counterparty" className="contents">
                  <dt className="text-ink/70">{t(dict, "panel.deal.counterparty", {}, locale)}</dt>
                  <dd>{`${confirmation.counterparty.pseudonym} · ${confirmation.counterparty.legalName}`}</dd>
                </div>
              </dl>
            ) : null}
            {handover.lastError ? <p className="text-signal">{t(dict, "panel.deal.handover.error", { error: handover.lastError }, locale)}</p> : null}
            {handover.status === "DONE" ? (
              <Link href={`/${locale}/agency/cases`} className="self-start hover:text-accent">
                {tr("openCases")} <span aria-hidden>→</span>
              </Link>
            ) : null}
          </div>
        </Card>
      ) : null}
      {open ? (
        <Card>
          <form action={proposeOnOfferAction} className="flex flex-col gap-3 text-sm">
            <input type="hidden" name="locale" value={locale} />
            <input type="hidden" name="offerId" value={offer.id} />
            <h2 className="font-display text-2xl font-medium">{tr(proposal ? "update" : "propose")}</h2>
            <p className="text-ink/70">{tr("proposeNote")}</p>
            <CollectTermsFields dict={dict} locale={locale} value={proposal?.collection} />
            <button type="submit" className={`${BUTTON} self-start`}>
              {tr(proposal ? "update" : "propose")}
            </button>
          </form>
        </Card>
      ) : null}
    </div>
  );
}
