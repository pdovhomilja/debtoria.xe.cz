import { escapeHtml } from "./escape";
import { date, methodLine, money, partiesHtml, type DocumentInputs } from "./claim-statement";

// Upomínka (B06, spec §11, kind NOTICE): the creditor reminds the debtor of the invoices and the amount
// owed on the calculation date. CS only; the inputs are the version's inputsSnapshot. Sending is B09.
export function reminder(inputs: DocumentInputs): { title: string; body: string } {
  const { balance: b, currency } = inputs;
  const rows = inputs.interest.items
    .map((i) => `<tr><td>${escapeHtml(i.sourceId ?? inputs.reference)}</td><td>${i.dueDate ? date(i.dueDate) : "–"}</td><td class="num">${money(i.principal, currency)}</td></tr>`)
    .join("\n");

  const body = `<h1>Upomínka</h1>
${partiesHtml(inputs)}
<p>Věřitel <strong>${escapeHtml(inputs.creditor.name)}</strong> Vás upomíná o úhradu pohledávky (případ ${escapeHtml(inputs.reference)}) z těchto faktur:</p>
<table>
<tr><th>Faktura</th><th>Splatnost</th><th>Jistina</th></tr>
${rows}
</table>
<p>Ke dni ${date(inputs.asOf)} zbývá uhradit <strong data-field="total">${money(b.total, currency)}</strong>
(jistina ${money(b.principal, currency)}, úrok z prodlení ${money(b.lateInterest, currency)}, úrok ${money(b.interest, currency)}, náklady ${money(b.costs, currency)}).</p>
<p class="method">${methodLine(inputs.interest)}</p>
<p>Žádáme Vás o úhradu bez zbytečného odkladu. Pokud jste již zaplatili, považujte tuto upomínku za bezpředmětnou.</p>`;
  return { title: `Upomínka ${inputs.reference}`, body };
}
