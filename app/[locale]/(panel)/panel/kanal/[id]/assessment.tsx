import type { ReactNode } from "react";
import type { Locale } from "@/lib/i18n/locales";
import { t, type Dict } from "@/lib/i18n/t";
import { fmtDate } from "@/lib/i18n/format";
import { documentLabel } from "@/lib/i18n/labels";
import { ASSESSMENT_TERMS, DEBTOR_FIELDS } from "@/lib/domain/visibility";
import type { GrantView, InForceView } from "@/lib/services/access-grants";
import { Badge, Card } from "@/components/ui";
import { acceptAssessmentAction, grantAssessmentAction, revokeAssessmentAction } from "./actions";

const BUTTON = "rounded-[32px] border border-ink px-4 py-1.5 text-[13px] hover:bg-ink hover:text-paper";
const FIELD = "rounded-[5px] border border-rule bg-transparent p-2 text-sm outline-none focus:border-accent";

type Props = {
  side: "OWNER" | "COUNTERPARTY";
  grants: GrantView[];
  inForce: InForceView | null;
  documents: { id: string; docType: string; version: number }[]; // grantable, owner side only
  maxDays: number;
  dict: Dict;
  locale: Locale;
  hidden: ReactNode;
};

// U1 in the channel (A13): the owner grants and revokes, the counterparty accepts the terms and,
// while the grant is in force, sees the granted debtor fields and documents.
export function Assessment({ side, grants, inForce, documents, maxDays, dict, locale, hidden }: Props) {
  const tr = (key: string, vars: Record<string, string | number> = {}) => t(dict, `panel.channel.assessment.${key}`, vars, locale);
  const terms = locale === "cs" ? ASSESSMENT_TERMS.cs : ASSESSMENT_TERMS.en;

  return (
    <Card>
      <div className="flex flex-col gap-4 text-sm">
        <h2 className="font-display text-2xl font-medium">{tr("title")}</h2>

        {inForce ? (
          <div className="flex flex-col gap-2">
            <p>{tr("inForce", { date: fmtDate(inForce.validUntil, locale) })}</p>
            <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
              {(["name", "vatId", "address"] as const)
                .filter((k) => k in inForce.debtor)
                .map((k) => (
                  <div key={k} className="contents">
                    <dt className="text-ink/70">{tr(`field.${k}`)}</dt>
                    <dd>{k === "address" ? Object.values((inForce.debtor.address ?? {}) as object).join(", ") || "–" : String(inForce.debtor[k] ?? "–")}</dd>
                  </div>
                ))}
            </dl>
            <ul className="flex flex-col gap-1">
              {inForce.documents.map((d) => (
                <li key={d.id}>
                  <a href={`/api/doc/${d.id}`} className="underline hover:text-accent">
                    {d.docType === "assessment-sheet" ? tr("sheet") : documentLabel(dict, locale, d)}
                  </a>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {grants.length > 0 ? (
          <ul className="flex flex-col gap-2">
            {grants.map((g) => (
              <li key={g.id} className="flex flex-col gap-2 border-b border-rule pb-2">
                <div className="flex flex-wrap items-center gap-3">
                  <Badge tone={g.status === "IN_FORCE" ? "success" : g.status === "AWAITING_GRANTEE" ? "warning" : "default"}>{tr(`status.${g.status}`)}</Badge>
                  <span>{g.purpose}</span>
                  <span className="font-mono text-[11px] text-ink/70">
                    {tr("scope", { docs: g.documentCount, fields: g.scopeFields.map((k) => tr(`field.${k}`)).join(", ") || "–", date: fmtDate(g.validUntil, locale) })}
                  </span>
                </div>
                {side === "COUNTERPARTY" && g.status === "AWAITING_GRANTEE" ? (
                  g.termsVersion === ASSESSMENT_TERMS.version ? (
                    <form action={acceptAssessmentAction} className="flex flex-col items-start gap-2">
                      {hidden}
                      <input type="hidden" name="grantId" value={g.id} />
                      <input type="hidden" name="termsVersion" value={ASSESSMENT_TERMS.version} />
                      <p className="text-[13px] text-ink/80">{terms}</p>
                      <button type="submit" className={BUTTON}>
                        {tr("accept")}
                      </button>
                    </form>
                  ) : (
                    <p className="text-[13px] text-ink/80">{tr("termsOutdated")}</p>
                  )
                ) : null}
                {side === "OWNER" && (g.status === "IN_FORCE" || g.status === "AWAITING_GRANTEE") ? (
                  <form action={revokeAssessmentAction} className="flex flex-wrap items-end gap-2">
                    {hidden}
                    <input type="hidden" name="grantId" value={g.id} />
                    <input name="reason" aria-label={tr("reason")} placeholder={tr("reason")} className={FIELD} />
                    <button type="submit" className={BUTTON}>
                      {tr("revoke")}
                    </button>
                  </form>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-ink/70">{tr(side === "OWNER" ? "noneOwner" : "noneCounterparty")}</p>
        )}

        {side === "OWNER" && maxDays === 0 ? <p className="text-ink/70">{tr("configMissing")}</p> : null}
        {side === "OWNER" && maxDays > 0 ? (
          <form action={grantAssessmentAction} className="flex flex-col items-start gap-3">
            {hidden}
            <label className="flex w-full flex-col text-[12px]">
              {tr("purpose")}
              <input name="purpose" required maxLength={500} className={FIELD} />
            </label>
            <fieldset className="flex flex-wrap gap-3">
              <legend className="text-[12px]">{tr("documents")}</legend>
              {documents.length === 0 ? <span className="text-ink/70">{tr("noDocuments")}</span> : null}
              {documents.map((d) => (
                <label key={d.id} className="flex items-center gap-1">
                  <input type="checkbox" name="docVersionIds" value={d.id} />
                  {documentLabel(dict, locale, d)}
                </label>
              ))}
            </fieldset>
            <fieldset className="flex flex-wrap gap-3">
              <legend className="text-[12px]">{tr("fields")}</legend>
              {DEBTOR_FIELDS.map((k) => (
                <label key={k} className="flex items-center gap-1">
                  <input type="checkbox" name="debtorFields" value={k} />
                  {tr(`field.${k}`)}
                </label>
              ))}
            </fieldset>
            <label className="flex flex-col text-[12px]">
              {tr("days", { max: maxDays })}
              <input name="days" type="number" min="1" max={maxDays} step="1" defaultValue={Math.min(2, maxDays)} required className={FIELD} />
            </label>
            <span className="text-[12px] text-ink/70">{tr("sheetNote")}</span>
            <button type="submit" className={BUTTON}>
              {tr("grant")}
            </button>
          </form>
        ) : null}
      </div>
    </Card>
  );
}
