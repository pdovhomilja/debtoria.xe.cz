import { escapeHtml } from "./escape";
import { formatNumber } from "./layout";
import { date, methodLine, money, type DocumentInputs } from "./claim-statement";
import { balanceTable, invoiceRows } from "./presuit-draft";

// Pracovní návrh žaloby (B08, spec §10.8, §11, kind WORKING_DRAFT): parties, the invoices, the claim the way
// a petitum states it, and the amount to the calculation date. Without an uploaded contract the facts
// use the oral-order wording; a contractual penalty is never claimed (the case data has none). The app
// never sends or files it: an attorney issues the lawsuit. CS only; the inputs are the inputsSnapshot.

export function lawsuitDraft(inputs: DocumentInputs): { title: string; body: string } {
  const { balance: b, currency } = inputs;
  const d = inputs.debtor;
  const contract = inputs.caseFile.some((f) => f.origin === "UPLOADED" && f.docType === "contract");
  const rateOf = (pct: string) => `${formatNumber(pct, "CS")} %`;

  // One line per interest segment; the open segment of an unpaid item runs "do zaplacení".
  const interestLines = inputs.interest.items.flatMap((i) => {
    if (!i.rate || i.missingRate) return [];
    return i.segments.map((s, n) => {
      const open = n === i.segments.length - 1 && s.to === inputs.asOf;
      return `<li>úrok z prodlení ve výši ${rateOf(i.rate!.ratePct)} ročně z částky ${money(s.principal, currency)} od ${date(s.from)} ${open ? "do zaplacení" : `do ${date(s.to)}`} (faktura ${escapeHtml(i.sourceId ?? inputs.reference)})</li>`;
    });
  });
  const claimed = b.principal + b.interest + b.costs;

  const body = `<h1>Žaloba o zaplacení ${money(claimed, currency)} s příslušenstvím</h1>
<p>Soud: doplní advokát</p>
<p>Žalobce: <strong>${escapeHtml(inputs.creditor.name)}</strong>${inputs.creditor.vatId ? `, ${escapeHtml(inputs.creditor.vatId)}` : ""}</p>
<p>Žalovaný: <strong>${escapeHtml(d.name)}</strong>${d.vatId ? `, ${escapeHtml(d.vatId)}` : ""}, ${escapeHtml(d.address.street)}, ${escapeHtml(d.address.zip)} ${escapeHtml(d.address.city)}</p>
<h2>Skutkový stav</h2>
<p>${
    contract
      ? "Žalobce poskytl žalovanému plnění na základě smlouvy (viz soupis důkazů) a vyúčtoval je těmito fakturami:"
      : "Písemná smlouva mezi účastníky nebyla uzavřena. Žalobce poskytl žalovanému plnění na základě jeho ústní objednávky a vyúčtoval je těmito fakturami:"
  }</p>
<table>
<tr><th>Faktura</th><th>Splatnost</th><th>Jistina</th></tr>
${invoiceRows(inputs)}
</table>
<p>Žalovaný faktury v době splatnosti neuhradil. Žalobce jej vyzval k plnění předžalobní výzvou (§ 142a OSŘ). Důkazy: viz soupis důkazů.</p>
<h2>Výše pohledávky ke dni ${date(inputs.asOf)}</h2>
${balanceTable(inputs)}
<p class="method">${methodLine(inputs.interest)}</p>
<h2>Návrh výroku</h2>
<p>Žalovaný je povinen zaplatit žalobci částku <strong data-field="claimed">${money(claimed, currency)}</strong>${interestLines.length > 0 ? " a dále:" : "."}</p>
${interestLines.length > 0 ? `<ul>\n${interestLines.join("\n")}\n</ul>` : ""}
<p>to vše do 3 dnů od právní moci rozsudku.</p>`;
  return { title: `Žaloba (pracovní návrh) ${inputs.reference}`, body };
}
