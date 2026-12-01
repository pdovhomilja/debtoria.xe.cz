import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale, type Locale } from "@/lib/i18n/locales";
import { t, type Dict } from "@/lib/i18n/t";
import { fmtDate, fmtPct } from "@/lib/i18n/format";
import { documentLabel } from "@/lib/i18n/labels";
import { requireCreditorOrg } from "@/lib/authz";
import { listMessages, shareableAttachments, type MessageView } from "@/lib/services/channels";
import { QUESTIONS } from "@/lib/domain/message-kinds";
import { Badge, Card } from "@/components/ui";
import { env } from "@/lib/env";
import { assessmentMaxDays, grantableDocuments, readAssessment } from "@/lib/services/access-grants";
import { sendFreeAction, sendStructuredAction } from "./actions";
import { Assessment } from "./assessment";
import { channelDeal } from "@/lib/services/deals";
import { proposeTermsAction } from "../../dohoda/[id]/actions";

const BUTTON = "rounded-[32px] border border-ink px-4 py-1.5 text-[13px] hover:bg-ink hover:text-paper";
const FIELD = "rounded-[5px] border border-rule bg-transparent p-2 text-sm outline-none focus:border-accent";

function Body({ m, dict, locale, channelId }: { m: MessageView; dict: Dict; locale: Locale; channelId: string }) {
  const tr = (key: string, vars: Record<string, string | number> = {}) => t(dict, `panel.channel.${key}`, vars, locale);
  if (m.kind === "FREE") {
    return (
      <div className="flex flex-col gap-1">
        {m.body ? <p className="whitespace-pre-wrap">{m.body}</p> : null}
        {m.hasAttachment ? (
          <a href={`/${locale}/panel/kanal/${channelId}/priloha/${m.id}`} className="text-[13px] underline hover:text-accent">
            {tr("attachment")}
          </a>
        ) : null}
      </div>
    );
  }
  const v = (m.values ?? {}) as Record<string, string | number>;
  if (m.structuredType === "QUESTION") return <p>{tr(`question.${v.question}`)}</p>;
  if (m.structuredType === "PROPOSE_TERMS") {
    return (
      <p>
        {tr("kind.PROPOSE_TERMS")}:{" "}
        {[v.price !== undefined && tr("terms.price", { n: v.price, currency: v.currency }), v.commissionPct !== undefined && tr("terms.commission", { n: fmtPct(v.commissionPct, locale) })]
          .filter(Boolean)
          .join(" · ")}
      </p>
    );
  }
  return <p>{tr(`kind.${m.structuredType}`)}</p>;
}

// One channel between the owner and one counterparty (A12). Before U1 only structured messages;
// after U1 free text and redacted files, delivered once support approves them.
export default async function ChannelPage({ params, searchParams }: PageProps<"/[locale]/panel/kanal/[id]">) {
  const { locale, id } = await params;
  if (!isLocale(locale)) notFound();
  const { user, org } = await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const result = await listMessages(user.id, org.id, id);
  if (!result.ok) notFound();
  const files = result.assessment ? await shareableAttachments(user.id, org.id, id) : [];
  const u1 = await readAssessment(user.id, org.id, id);
  if (!u1.ok) notFound();
  const maxDays = u1.side === "OWNER" ? await assessmentMaxDays(env.APP_ENV) : null;
  const grantable = maxDays ? await grantableDocuments(user.id, org.id, id) : [];
  const dealId = await channelDeal(user.id, org.id, id);
  const refused = (await searchParams).refused;
  const tr = (key: string, vars: Record<string, string | number> = {}) => t(dict, `panel.channel.${key}`, vars, locale);
  const hidden = (
    <>
      <input type="hidden" name="locale" value={locale} />
      <input type="hidden" name="channelId" value={id} />
    </>
  );

  return (
    <div className="flex max-w-3xl flex-col gap-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{tr("title")}.</h1>
        <Badge tone={result.assessment ? "success" : "default"}>{tr(result.assessment ? "phase.U1" : "phase.U0")}</Badge>
      </div>
      <p className="text-sm text-ink/70">{tr(result.assessment ? "intro.U1" : "intro.U0")}</p>
      {typeof refused === "string" ? (
        <Card className="border-signal-yellow">
          <p className="text-sm">{refused === "SENT_FOR_MODERATION" ? tr("sentForModeration") : tr("refused", { code: refused })}</p>
        </Card>
      ) : null}

      {result.messages.length === 0 ? (
        <p className="text-sm text-ink/70">{tr("empty")}</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {result.messages.map((m) => (
            <li key={m.id} data-message-id={m.id} className={`border-b border-rule pb-3 text-sm ${m.mine ? "pl-8" : ""}`}>
              <div className="mb-1 flex items-center gap-3 font-mono text-[11px] text-ink/70">
                <span>{tr(m.mine ? "mine" : "theirs")}</span>
                <span>{fmtDate(m.createdAt, locale)}</span>
                {m.moderation === "PENDING" || m.moderation === "REJECTED" ? (
                  <Badge tone={m.moderation === "REJECTED" ? "danger" : "warning"}>{tr(`moderation.${m.moderation}`)}</Badge>
                ) : null}
              </div>
              <Body m={m} dict={dict} locale={locale} channelId={id} />
            </li>
          ))}
        </ul>
      )}

      <Card>
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap gap-2">
            {(result.side === "COUNTERPARTY" ? ["REQUEST_ASSESSMENT", "ACCEPT", "DECLINE"] : ["ACCEPT", "DECLINE"]).map((type) => (
              <form key={type} action={sendStructuredAction}>
                {hidden}
                <input type="hidden" name="type" value={type} />
                <button type="submit" className={BUTTON}>
                  {tr(`kind.${type}`)}
                </button>
              </form>
            ))}
          </div>
          <form action={sendStructuredAction} className="flex flex-wrap items-end gap-2">
            {hidden}
            <input type="hidden" name="type" value="PROPOSE_TERMS" />
            <label className="flex flex-col text-[12px]">
              {tr("terms.priceLabel")}
              <input name="price" type="number" min="1" step="1" className={FIELD} />
            </label>
            <label className="flex flex-col text-[12px]">
              {tr("terms.commissionLabel")}
              <input name="commissionPct" type="number" min="0.1" max="100" step="0.1" className={FIELD} />
            </label>
            <select name="currency" aria-label={tr("terms.currency")} className={FIELD}>
              <option>CZK</option>
              <option>EUR</option>
            </select>
            <button type="submit" className={BUTTON}>
              {tr("kind.PROPOSE_TERMS")}
            </button>
          </form>
          {result.side === "COUNTERPARTY" ? (
            <form action={sendStructuredAction} className="flex flex-wrap items-end gap-2">
              {hidden}
              <input type="hidden" name="type" value="QUESTION" />
              <select name="question" aria-label={tr("kind.QUESTION")} className={FIELD}>
                {QUESTIONS.map((q) => (
                  <option key={q} value={q}>
                    {tr(`question.${q}`)}
                  </option>
                ))}
              </select>
              <button type="submit" className={BUTTON}>
                {tr("kind.QUESTION")}
              </button>
            </form>
          ) : null}
          {result.assessment ? (
            <form action={sendFreeAction} className="flex flex-col items-start gap-2">
              {hidden}
              <textarea name="body" maxLength={4000} aria-label={tr("freeLabel")} placeholder={tr("freeLabel")} className={`${FIELD} w-full min-h-24`} />
              {files.length > 0 ? (
                <select name="attachmentDocVersionId" aria-label={tr("attachment")} className={FIELD}>
                  <option value="">{tr("noAttachment")}</option>
                  {files.map((d) => (
                    <option key={d.id} value={d.id}>
                      {documentLabel(dict, locale, d)}
                    </option>
                  ))}
                </select>
              ) : null}
              <button type="submit" className={BUTTON}>
                {tr("sendFree")}
              </button>
              <span className="text-[12px] text-ink/70">{tr("moderationNote")}</span>
            </form>
          ) : null}
        </div>
      </Card>
      <Card>
        {dealId ? (
          <a href={`/${locale}/panel/dohoda/${dealId}`} className="text-sm underline hover:text-accent">
            {tr("deal.open")}
          </a>
        ) : (
          <form action={proposeTermsAction} className="flex flex-wrap items-end gap-2">
            {hidden}
            <label className="flex flex-col text-[12px]">
              {tr("terms.priceLabel")}
              <input name="price" type="number" min="1" step="0.01" className={FIELD} />
            </label>
            <label className="flex flex-col text-[12px]">
              {tr("terms.commissionLabel")}
              <input name="commissionPct" type="number" min="0.01" max="100" step="0.01" className={FIELD} />
            </label>
            <button type="submit" className={BUTTON}>
              {tr("deal.start")}
            </button>
          </form>
        )}
      </Card>
      <Assessment side={u1.side} grants={u1.grants} inForce={u1.inForce} documents={grantable} maxDays={maxDays ?? 0} dict={dict} locale={locale} hidden={hidden} />
      <a href={`/${locale}/panel/kanal/export`} className="text-[13px] underline hover:text-accent">
        {tr("export")}
      </a>
    </div>
  );
}
