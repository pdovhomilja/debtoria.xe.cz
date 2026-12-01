import { t, type Dict } from "./t";

// A document version as a person names it (U02). An invoice is "Faktura č. <number>" when the caller
// knows the number (its claim item), otherwise "Faktura <n>": the versions of an invoice are separate
// invoices, not revisions. Other documents keep "· v<n>". A redacted copy is named like its source.
export function documentLabel(dict: Dict, locale: string, d: { docType: string; version: number }, invoiceNo?: string | null): string {
  const type = d.docType.replace(/-redacted$/, "");
  if (type === "invoice") return invoiceNo ? t(dict, "documents.invoiceNo", { number: invoiceNo }, locale) : t(dict, "documents.invoiceN", { n: d.version }, locale);
  const key = `documents.kind.${type}`;
  const name = t(dict, key, {}, locale);
  return `${name === key ? t(dict, "documents.generic", {}, locale) : name} · v${d.version}`;
}

// A known key by its label; an unknown code stays visible as it is, never as a dotted key (U08).
export function labelOr(dict: Dict, locale: string, key: string, raw: string): string {
  const label = t(dict, key, {}, locale);
  return label === key ? raw : label;
}

// The audit log as a person reads it (U08). Action codes contain dots, so their labels are read from the
// `admin.audit.actions` map directly, not through t()'s dotted path. A refused binding action
// ("deal.approve.refused") names what was attempted. An unknown code stays visible as it is.
export function auditActionLabel(dict: Dict, locale: string, action: string): string {
  const audit = (dict.admin as Dict).audit as Dict;
  const label = (audit.actions as Dict)[action];
  if (typeof label === "string") return label;
  const attempt = action.endsWith(".refused") ? (audit.attempts as Dict)[action.slice(0, -".refused".length)] : undefined;
  return typeof attempt === "string" ? t(dict, "admin.audit.refused", { attempt }, locale) : action;
}

// A row of the case history (U12): a handover step by its name ("Předání: balíček odeslán"), the rest by
// the audit label.
export function historyLabel(dict: Dict, locale: string, e: { action: string; step?: string }): string {
  const step = e.step && (((dict.admin as Dict).audit as Dict).handoverSteps as Dict)[e.step];
  return typeof step === "string" ? step : auditActionLabel(dict, locale, e.action);
}
