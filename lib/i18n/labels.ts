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
