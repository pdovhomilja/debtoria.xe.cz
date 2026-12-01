import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDate } from "@/lib/i18n/format";
import { documentLabel } from "@/lib/i18n/labels";
import { invoiceNumbers } from "@/lib/services/document-labels";
import { requireRole } from "@/lib/authz";
import { attorneyOrder } from "@/lib/services/legal-orders";
import { Badge, Card } from "@/components/ui";
import { issueDocumentAction, respondToOrderAction } from "./actions";

const RESULTS = ["ACCEPTED", "DECLINED", "NEEDS_INFO", "ISSUED", "BAD_FILE", "CONFLICT_NOT_DECLARED", "WRONG_STATUS", "NOT_FOUND", "INVALID"];
const FIELD = "w-full max-w-md border border-ink bg-paper px-3 py-2 text-sm";
const PRIMARY =
  "inline-flex w-fit items-center gap-3 rounded-[32px] bg-accent px-5 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover";
const SECONDARY = "inline-flex w-fit items-center gap-3 rounded-[32px] border border-ink px-5 py-2 text-[13px] transition-colors hover:bg-ink hover:text-paper";

// One legal order (B14): the case reference, the client and only the documents the client shared.
export default async function AttorneyOrderPage({ params, searchParams }: PageProps<"/[locale]/attorney/zakazky/[id]">) {
  const { locale, id } = await params;
  if (!isLocale(locale)) notFound();
  const { user } = await requireRole("ATTORNEY");
  const order = await attorneyOrder(user.id, id);
  if (!order) notFound();
  const dict = await getDictionary(locale);
  const numbers = await invoiceNumbers(order.documents.map((d) => d.id));
  const tr = (k: string, vars: Record<string, string | number> = {}) => t(dict, `attorney.${k}`, vars, locale);
  const sp = await searchParams;
  const result = typeof sp.result === "string" ? (RESULTS.includes(sp.result) ? sp.result : "INVALID") : null;
  const hidden = (decision: string) => (
    <>
      <input type="hidden" name="locale" value={locale} />
      <input type="hidden" name="orderId" value={order.id} />
      <input type="hidden" name="decision" value={decision} />
    </>
  );

  return (
    <div className="flex flex-col gap-8">
      <h1 className="font-mono text-[clamp(28px,3.5vw,48px)] tracking-[-0.01em]">{order.case.reference}</h1>
      {result ? (
        <p className="text-sm" role="status">
          {tr(`result.${result}`)}
        </p>
      ) : null}
      <dl className="grid grid-cols-[auto_1fr] gap-x-8 gap-y-2 text-sm">
        <dt>{tr("client")}</dt>
        <dd>{order.clientName}</dd>
        <dt>{tr("scope")}</dt>
        <dd>{t(dict, `panel.card.attorney.scopeName.${order.scope}`, {}, locale)}</dd>
        <dt>{tr("statusLabel")}</dt>
        <dd>
          <Badge>{t(dict, `panel.card.attorney.status.${order.status}`, {}, locale)}</Badge>
        </dd>
        <dt>{tr("orderedAt")}</dt>
        <dd className="font-mono">{fmtDate(order.createdAt, locale)}</dd>
        {order.attorneyPriceNote ? (
          <>
            <dt>{tr("priceNote")}</dt>
            <dd>{order.attorneyPriceNote}</dd>
          </>
        ) : null}
        {order.infoRequest ? (
          <>
            <dt>{tr("question")}</dt>
            <dd>{order.infoRequest}</dd>
          </>
        ) : null}
        {order.infoReply ? (
          <>
            <dt>{tr("reply")}</dt>
            <dd>{order.infoReply}</dd>
          </>
        ) : null}
      </dl>

      <section className="flex flex-col gap-3">
        <h2 className="text-[11px] uppercase tracking-[0.14em]">{tr("docs")}</h2>
        {order.documents.length === 0 ? (
          <p className="text-sm text-ink/70">{tr("noDocs")}</p>
        ) : (
          <ul className="flex flex-col gap-2 text-sm">
            {order.documents.map((d) => (
              <li key={d.id}>
                <a href={`/api/doc/${d.id}`} className="font-mono underline hover:text-accent">
                  {documentLabel(dict, locale, d, numbers.get(d.id))}
                </a>
                {d.id === order.issuedDocVersionId ? <span className="ml-2">{t(dict, "panel.card.attorney.status.ISSUED", {}, locale)}</span> : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      {order.status === "REQUESTED" ? (
        <Card>
          <div className="flex flex-col gap-6">
            <form action={respondToOrderAction} className="flex flex-col gap-3">
              {hidden("ACCEPT")}
              <label className="flex items-center gap-3 text-sm">
                <input type="checkbox" name="conflictFree" required className="size-4 accent-accent" />
                {tr("conflict")}
              </label>
              <label className="flex flex-col gap-2 text-sm">
                {tr("priceNoteLabel")}
                <textarea name="priceNote" className={FIELD} />
              </label>
              <button type="submit" className={PRIMARY}>
                {tr("accept")}
              </button>
            </form>
            <form action={respondToOrderAction}>
              {hidden("DECLINE")}
              <button type="submit" className={SECONDARY}>
                {tr("decline")}
              </button>
            </form>
          </div>
        </Card>
      ) : null}

      {order.status === "ACCEPTED" ? (
        <Card>
          <form action={issueDocumentAction} className="flex flex-col gap-3">
            <input type="hidden" name="locale" value={locale} />
            <input type="hidden" name="orderId" value={order.id} />
            <h2 className="text-[11px] uppercase tracking-[0.14em]">{tr("issueTitle")}</h2>
            <p className="max-w-2xl text-sm text-ink/70">{tr("issueNote")}</p>
            <input type="file" name="file" required accept="application/pdf" className="text-sm" />
            <button type="submit" className={PRIMARY}>
              {tr("issue")}
            </button>
          </form>
        </Card>
      ) : null}

      {order.status === "ACCEPTED" ? (
        <Card>
          <form action={respondToOrderAction} className="flex flex-col gap-3">
            {hidden("NEEDS_INFO")}
            <label className="flex flex-col gap-2 text-sm">
              {tr("question")}
              <textarea name="question" required className={FIELD} />
            </label>
            <button type="submit" className={SECONDARY}>
              {tr("ask")}
            </button>
          </form>
        </Card>
      ) : null}
    </div>
  );
}
