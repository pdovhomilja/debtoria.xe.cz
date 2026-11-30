import { escapeHtml } from "./escape";
import { date, methodLine, money, partiesHtml, type DocumentInputs } from "./claim-statement";

// Pracovní návrh předžalobní výzvy (B08, spec §11, kind WORKING_DRAFT): the § 142a OSŘ demand with the
// invoices and the amount owed on the calculation date. Only the attorney-issued version is ever sent
// (B15). CS only; the inputs are the version's inputsSnapshot.

export function balanceTable(inputs: DocumentInputs): string {
  const { balance: b, currency } = inputs;
  const row = (label: string, field: string, h: number) => `<tr><th>${label}</th><td class="num" data-field="${field}">${money(h, currency)}</td></tr>`;
  return `<table>
${row("Jistina", "principal", b.principal)}
${row("Úrok z prodlení", "lateInterest", b.lateInterest)}
${row("Úrok", "interest", b.interest)}
${row("Náklady", "costs", b.costs)}
${row("Celkem", "total", b.total)}
</table>`;
}

export function invoiceRows(inputs: DocumentInputs): string {
  return inputs.interest.items
    .map((i) => `<tr><td>${escapeHtml(i.sourceId ?? inputs.reference)}</td><td>${i.dueDate ? date(i.dueDate) : "–"}</td><td class="num">${money(i.principal, inputs.currency)}</td></tr>`)
    .join("\n");
}

export function presuitDraft(inputs: DocumentInputs): { title: string; body: string } {
  const body = `<h1>Předžalobní výzva k plnění (§ 142a OSŘ)</h1>
${partiesHtml(inputs)}
<p>Věřitel <strong>${escapeHtml(inputs.creditor.name)}</strong> Vás vyzývá k zaplacení pohledávky (případ ${escapeHtml(inputs.reference)}) z těchto faktur:</p>
<table>
<tr><th>Faktura</th><th>Splatnost</th><th>Jistina</th></tr>
${invoiceRows(inputs)}
</table>
<p>Ke dni ${date(inputs.asOf)} zbývá uhradit:</p>
${balanceTable(inputs)}
<p class="method">${methodLine(inputs.interest)}</p>
<p>Nebude-li pohledávka uhrazena, může věřitel podat žalobu nejdříve 7 dní po odeslání této výzvy (§ 142a odst. 1 OSŘ).</p>`;
  return { title: `Předžalobní výzva ${inputs.reference}`, body };
}
