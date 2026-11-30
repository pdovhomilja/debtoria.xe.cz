import Link from "next/link";
import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDate, fmtMoney } from "@/lib/i18n/format";
import { requireCreditorOrg } from "@/lib/authz";
import { loadCaseCard } from "@/lib/services/case-read";
import { readClaimItem } from "@/lib/services/claims";
import { Badge, Card, Table } from "@/components/ui";
import { activateCaseAction, addClaimItemAction, confirmClaimItemAction, updateClaimItemAction } from "../actions";
import { BUTTON, FIELD, resultKey } from "../form";

// SPRAVOVAT intake, steps 2 and 3 on the draft card: claim items typed next to their invoice PDFs,
// confirmed one by one, then activation (B01). A refused case is a 404, as on the card.
export default async function ClaimItemsStepPage({ params, searchParams }: PageProps<"/[locale]/panel/spravovat/novy/[id]">) {
  const { locale, id } = await params;
  if (!isLocale(locale)) notFound();
  const { user } = await requireCreditorOrg();
  const loaded = await loadCaseCard(user.id, id);
  if (!loaded.ok) notFound();
  const card = loaded.value;
  const dict = await getDictionary(locale);
  const sp = await searchParams;
  const result = resultKey(sp.result);
  const dup = typeof sp.dup === "string" ? await readClaimItem(user.id, sp.dup) : null;
  const tr = (k: string, vars: Record<string, string> = {}) => t(dict, `panel.intake.${k}`, vars, locale);
  const o = card.overview;
  const draft = o.manageStage === "DRAFT";
  const hidden = (
    <>
      <input type="hidden" name="locale" value={locale} />
      <input type="hidden" name="caseId" value={o.id} />
    </>
  );
  const itemFields = (v?: { sourceId: string; principal: string; issueDate?: string; dueDate: string; description?: string }) => (
    <>
      <label className="flex flex-col gap-2 text-sm">
        {tr("sourceId")}
        <input name="sourceId" required defaultValue={v?.sourceId} className={FIELD} />
      </label>
      <label className="flex flex-col gap-2 text-sm">
        {t(dict, "panel.card.items.principal", {}, locale)} ({o.currency})
        <input name="principal" required inputMode="decimal" defaultValue={v?.principal} className={FIELD} />
      </label>
      <label className="flex flex-col gap-2 text-sm">
        {tr("issueDate")}
        <input type="date" name="issueDate" defaultValue={v?.issueDate} className={FIELD} />
      </label>
      <label className="flex flex-col gap-2 text-sm">
        {t(dict, "panel.card.items.dueDate", {}, locale)}
        <input type="date" name="dueDate" required defaultValue={v?.dueDate} className={FIELD} />
      </label>
      <label className="flex flex-col gap-2 text-sm">
        {t(dict, "panel.card.items.description", {}, locale)}
        <input name="description" defaultValue={v?.description} className={FIELD} />
      </label>
    </>
  );

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-3">
        <h1 className="font-mono text-[clamp(28px,3.5vw,48px)] tracking-[-0.01em]">
          {o.reference}
          <span className="ml-4 font-sans text-[clamp(16px,1.6vw,22px)]">{o.debtorName}</span>
        </h1>
        <Badge>{t(dict, `panel.card.manageStage.${o.manageStage}`, {}, locale)}</Badge>
      </div>

      {result ? (
        <Card className={["ADDED", "CONFIRMED", "UPDATED"].includes(result) ? "border-signal-green" : "border-signal"}>
          <p className="text-sm" role="status">{tr(`result.${result}`)}</p>
          {["CASE_LIMIT_REACHED", "READ_ONLY"].includes(result) ? (
            <Link href={`/${locale}/panel/tarif`} className="mt-3 inline-block text-sm underline hover:text-accent">
              {tr("upgrade")}
            </Link>
          ) : null}
        </Card>
      ) : null}

      {dup?.ok ? (
        <Card className="border-signal-yellow">
          <form action={updateClaimItemAction} className="flex flex-col gap-3">
            {hidden}
            <input type="hidden" name="itemId" value={dup.value.id} />
            <p className="text-sm" role="status">
              {tr("duplicate", { sourceId: dup.value.sourceId, reference: dup.value.reference })}{" "}
              <Link href={`/${locale}/panel/pripady/${dup.value.caseId}/polozky`} className="underline hover:text-accent">
                {dup.value.reference}
              </Link>
            </p>
            {itemFields(dup.value)}
            <button type="submit" className={BUTTON}>
              <span>{tr("update")}</span>
              <span aria-hidden>→</span>
            </button>
          </form>
        </Card>
      ) : null}

      <section className="flex flex-col gap-3">
        <h2 className="font-display text-xl font-medium">{tr("step2")}</h2>
        {card.items.length === 0 ? (
          <p className="text-sm text-ink/70">{t(dict, "panel.card.items.empty", {}, locale)}</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr>
                  <th>{tr("sourceId")}</th>
                  <th>{t(dict, "panel.card.items.principal", {}, locale)}</th>
                  <th>{tr("issueDate")}</th>
                  <th>{t(dict, "panel.card.items.dueDate", {}, locale)}</th>
                  <th>{t(dict, "panel.card.items.description", {}, locale)}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {card.items.map((i) => (
                  <tr key={i.id ?? "legacy"} data-item-id={i.id ?? undefined}>
                    <td className="font-mono">{i.sourceId ?? "—"}</td>
                    <td className="font-mono">{fmtMoney(i.principal, i.currency, locale)}</td>
                    <td className="font-mono">{i.issueDate ? fmtDate(i.issueDate, locale) : "—"}</td>
                    <td className="font-mono">{i.dueDate ? fmtDate(i.dueDate, locale) : "—"}</td>
                    <td>{i.label ?? "—"}</td>
                    <td>
                      {i.confirmed || !i.id ? (
                        <Badge tone="success">{tr("confirmed")}</Badge>
                      ) : (
                        <form action={confirmClaimItemAction}>
                          {hidden}
                          <input type="hidden" name="itemId" value={i.id} />
                          <button type="submit" className="text-[13px] underline hover:text-accent">
                            {tr("confirm")}
                          </button>
                        </form>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        )}
        <p className="font-mono text-sm">
          {tr("total")}: {fmtMoney(o.amount, o.currency, locale)}
        </p>
      </section>

      {draft ? (
        <>
          <form action={addClaimItemAction} className="flex max-w-2xl flex-col gap-3 border-t border-rule pt-6">
            {hidden}
            <h3 className="font-display text-lg font-medium">{tr("addItem")}</h3>
            <p className="text-sm text-ink/70">{tr("fileNote")}</p>
            <label className="flex flex-col gap-2 text-sm">
              {tr("file")}
              <input type="file" name="file" required accept="application/pdf" className="text-sm" />
            </label>
            {itemFields()}
            <button type="submit" className={BUTTON}>
              <span>{tr("addItem")}</span>
              <span aria-hidden>→</span>
            </button>
          </form>
          <form action={activateCaseAction} className="flex flex-col gap-3 border-t border-rule pt-6">
            {hidden}
            <h2 className="font-display text-xl font-medium">{tr("step3")}</h2>
            <button type="submit" className={BUTTON}>
              <span>{tr("activate")}</span>
              <span aria-hidden>→</span>
            </button>
          </form>
        </>
      ) : (
        <Card>
          <p className="text-sm text-ink/70">{tr("activeNote")}</p>
          <Link href={`/${locale}/panel/pripady/${o.id}/polozky`} className="mt-3 inline-block text-[13px] underline hover:text-accent">
            {tr("openCard")}
          </Link>
        </Card>
      )}
    </div>
  );
}
