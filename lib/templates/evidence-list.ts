import { escapeHtml } from "./escape";
import { date, methodLine, type DocumentInputs } from "./claim-statement";
import { balanceTable, invoiceRows } from "./presuit-draft";
import { pragueDay } from "@/lib/domain/presuit";

// Soupis důkazů (B08, spec §11, kind WORKING_DRAFT): the claim items with the calculation, every current
// document of the case (uploaded evidence and generated drafts, by version ID) and the dispatch records.
// CS only; the inputs are the version's inputsSnapshot.

const LABEL: Record<string, string> = {
  invoice: "Faktura",
  contract: "Smlouva",
  delivery: "Doklad o dodání",
  comms: "Korespondence",
  iou: "Uznání dluhu",
  other: "Jiný doklad",
  "claim-statement": "Výpis pohledávky",
  reminder: "Upomínka",
  "presuit-draft": "Pracovní návrh předžalobní výzvy (§ 142a OSŘ)",
  "lawsuit-draft": "Pracovní návrh žaloby",
};
const ORIGIN: Record<DocumentInputs["caseFile"][number]["origin"], string> = {
  UPLOADED: "nahráno",
  GENERATED: "vygenerováno",
  REDACTED_FLATTENED: "anonymizovaná kopie",
  ISSUED_BY_ATTORNEY: "vydal advokát",
};

export function evidenceList(inputs: DocumentInputs): { title: string; body: string } {
  const docs = inputs.caseFile
    .map((f, n) => `<tr><td>${n + 1}</td><td>${escapeHtml(LABEL[f.docType] ?? f.docType)}</td><td>${f.version}</td><td>${ORIGIN[f.origin]}</td><td>${date(f.createdAt.slice(0, 10))}</td><td>${escapeHtml(f.id)}</td></tr>`)
    .join("\n");
  const sent = inputs.dispatches
    .map((d) => `<tr><td>${date(pragueDay(new Date(d.at)))}</td><td>${escapeHtml(LABEL[d.docType] ?? d.docType)}</td><td>${escapeHtml(d.documentVersionId)}</td><td>${d.channel === "EMAIL" ? "e-mail" : "SMS"}</td><td>${escapeHtml(d.recipient)}</td><td>${d.contentSha256}</td></tr>`)
    .join("\n");

  const body = `<h1>Soupis důkazů</h1>
<p>Případ: <strong>${escapeHtml(inputs.reference)}</strong>, stav ke dni ${date(inputs.asOf)}</p>
<h2>Pohledávka</h2>
<table>
<tr><th>Faktura</th><th>Splatnost</th><th>Jistina</th></tr>
${invoiceRows(inputs)}
</table>
${balanceTable(inputs)}
<p class="method">${methodLine(inputs.interest)}</p>
<h2>Doklady ve spisu</h2>
${docs ? `<table>\n<tr><th>#</th><th>Doklad</th><th>Verze</th><th>Původ</th><th>Datum</th><th>ID verze</th></tr>\n${docs}\n</table>` : "<p>Žádné doklady.</p>"}
<h2>Odeslání</h2>
${sent ? `<table>\n<tr><th>Datum</th><th>Doklad</th><th>ID verze</th><th>Kanál</th><th>Příjemce</th><th>SHA-256 odeslaného obsahu</th></tr>\n${sent}\n</table>` : "<p>Záznamy o odeslání: žádné</p>"}`;
  return { title: `Soupis důkazů ${inputs.reference}`, body };
}
