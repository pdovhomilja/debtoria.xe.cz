import { notFound } from "next/navigation";
import { t } from "@/lib/i18n/t";
import { fmtDate } from "@/lib/i18n/format";
import { documentLabel } from "@/lib/i18n/labels";
import { invoiceNumbers } from "@/lib/services/document-labels";
import { requireCreditorOrg } from "@/lib/authz";
import { guard } from "@/lib/services/guard";
import { caseLegalOrders, verifiedAttorneys } from "@/lib/services/legal-orders";
import { Badge, Card, Table } from "@/components/ui";
import { CardShell, openCard } from "../card-shell";
import { BUTTON, FIELD } from "../../../spravovat/novy/form";
import { answerInfoRequestAction, orderLegalReviewAction } from "./actions";

const RESULTS = ["ORDERED", "ANSWERED", "INVALID", "ATTORNEY_NOT_VERIFIED", "NO_DOCUMENTS", "DOCUMENT_NOT_IN_CASE", "ORDER_OPEN", "WRONG_STATUS", "IDENTITY_REQUIRED", "REPRESENTATION_REQUIRED", "MFA_REQUIRED"];

// Advokát (B14): the case's legal orders, and for the acting person the order form: a verified
// attorney, the review asked for and exactly the documents the attorney may read. The attorney's price
// is the attorney's own note; the attorney invoices the client directly, Debtoria charges nothing.
export default async function CaseAttorneyPage({ params, searchParams }: PageProps<"/[locale]/panel/pripady/[id]/advokat">) {
  const { locale, dict, card } = await openCard(params);
  const { user } = await requireCreditorOrg();
  const loaded = await caseLegalOrders(user.id, card.overview.id);
  if (!loaded.ok) notFound();
  const canOrder = (await guard(user.id, "legal.order", { kind: "case", caseId: card.overview.id })).ok;
  const attorneys = canOrder ? await verifiedAttorneys() : [];
  const sp = await searchParams;
  const result = typeof sp.result === "string" ? (RESULTS.includes(sp.result) ? sp.result : "FORBIDDEN") : null;
  const tr = (k: string, vars: Record<string, string | number> = {}) => t(dict, `panel.card.attorney.${k}`, vars, locale);
  const versions = card.documents.flatMap((d) => (d.source === "version" ? [d] : []));
  const numbers = await invoiceNumbers(versions.map((v) => v.id));
  const label = (v: { id: string; name: string; version: number }) => documentLabel(dict, locale, { docType: v.name, version: v.version }, numbers.get(v.id));
  const docName = (id: string) => {
    const v = versions.find((d) => d.id === id);
    return v ? label(v) : id;
  };
  const hidden = (
    <>
      <input type="hidden" name="locale" value={locale} />
      <input type="hidden" name="caseId" value={card.overview.id} />
    </>
  );
  const docChoices = (shared: string[] = []) =>
    versions
      .filter((d) => !shared.includes(d.id))
      .map((d) => (
        <label key={d.id} className="flex items-center gap-3 text-sm">
          <input type="checkbox" name="docVersionIds" value={d.id} className="size-4 accent-accent" />
          <span className="font-mono">{label(d)}</span>
          <span className="text-ink/60">{fmtDate(d.createdAt, locale)}</span>
        </label>
      ));

  return (
    <CardShell locale={locale} dict={dict} card={card} tab="attorney">
      <div className="flex flex-col gap-8">
        {result ? (
          <p className="text-sm" role="status">
            {tr(`result.${result}`)}
          </p>
        ) : null}
        <p className="max-w-2xl text-sm text-ink/70">{tr("intro")}</p>

        {loaded.orders.length === 0 ? (
          <p className="text-sm text-ink/70">{tr("none")}</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr>
                  <th>{tr("attorney")}</th>
                  <th>{tr("scope")}</th>
                  <th>{tr("docs")}</th>
                  <th>{tr("statusLabel")}</th>
                  <th>{tr("priceNote")}</th>
                </tr>
              </thead>
              <tbody>
                {loaded.orders.map((o) => (
                  <tr key={o.id}>
                    <td>
                      {o.attorney.attorneyProfile?.firmName}
                      <span className="block font-mono text-xs text-ink/60">ČAK {o.attorney.attorneyProfile?.cakNumber}</span>
                    </td>
                    <td>{tr(`scopeName.${o.scope}`)}</td>
                    <td className="font-mono text-xs">{o.sharedDocVersionIds.map(docName).join(", ")}</td>
                    <td>
                      <Badge>{tr(`status.${o.status}`)}</Badge>
                      {o.issuedDocVersionId ? (
                        <a href={`/api/doc/${o.issuedDocVersionId}`} className="mt-2 block text-sm underline hover:text-accent">
                          {tr("issued", {
                            firm: o.attorney.attorneyProfile?.firmName ?? "",
                            date: fmtDate(versions.find((v) => v.id === o.issuedDocVersionId)?.createdAt ?? new Date(), locale),
                          })}
                        </a>
                      ) : null}
                      {o.infoRequest ? <span className="mt-2 block text-sm">{tr("question", { text: o.infoRequest })}</span> : null}
                      {o.infoReply ? <span className="mt-1 block text-sm text-ink/70">{tr("reply", { text: o.infoReply })}</span> : null}
                      {o.status === "NEEDS_INFO" && canOrder ? (
                        <form action={answerInfoRequestAction} className="mt-3 flex flex-col gap-2">
                          {hidden}
                          <input type="hidden" name="orderId" value={o.id} />
                          <textarea name="reply" required aria-label={tr("replyLabel")} placeholder={tr("replyLabel")} className={FIELD} />
                          {docChoices(o.sharedDocVersionIds)}
                          <button type="submit" className={BUTTON}>
                            {tr("replyButton")}
                          </button>
                        </form>
                      ) : null}
                    </td>
                    <td className="text-sm">{o.attorneyPriceNote ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}

        {canOrder ? (
          <Card>
            <form action={orderLegalReviewAction} className="flex flex-col gap-4">
              {hidden}
              <h2 className="text-[11px] uppercase tracking-[0.14em]">{tr("orderTitle")}</h2>
              {attorneys.length === 0 ? (
                <p className="text-sm text-ink/70">{tr("noAttorneys")}</p>
              ) : (
                <>
                  <label className="flex flex-col gap-2 text-sm">
                    {tr("attorney")}
                    <select name="attorneyUserId" required className={FIELD}>
                      {attorneys.map((a) => (
                        <option key={a.userId} value={a.userId}>
                          {a.firmName} (ČAK {a.cakNumber})
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="flex flex-col gap-2 text-sm">
                    {tr("scope")}
                    <select name="scope" required className={FIELD}>
                      <option value="REVIEW_PRESUIT">{tr("scopeName.REVIEW_PRESUIT")}</option>
                      <option value="REVIEW_LAWSUIT">{tr("scopeName.REVIEW_LAWSUIT")}</option>
                    </select>
                  </label>
                  <fieldset className="flex flex-col gap-2">
                    <legend className="mb-2 text-sm">{tr("chooseDocs")}</legend>
                    {versions.length === 0 ? <p className="text-sm text-ink/70">{tr("noDocuments")}</p> : docChoices()}
                  </fieldset>
                  <p className="max-w-2xl text-sm text-ink/70">{tr("consent")}</p>
                  <button type="submit" className={BUTTON}>
                    {tr("submit")}
                  </button>
                </>
              )}
            </form>
          </Card>
        ) : null}
      </div>
    </CardShell>
  );
}
