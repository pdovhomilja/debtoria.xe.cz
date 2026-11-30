import { renderLayout, formatMoney } from "./layout";
import { escapeHtml } from "./escape";

// Oznámení o postoupení pohledávky (D03): the last SELL handover step prepares it for the new owner,
// who sends it to the debtor. The app never sends it by itself.
export interface AssignmentNoticeInputs {
  dealVersionId: string;
  debtor: string;
  assignor: string;
  assignee: string;
  case: { reference: string; balance: string; currency: string };
}

export function assignmentNotice(i: AssignmentNoticeInputs): { title: string; html: string } {
  const title = "Oznámení o postoupení pohledávky";
  const assignor = escapeHtml(i.assignor);
  const assignee = escapeHtml(i.assignee);
  const body = `
<h1>${title}</h1>
<p>Dlužník: <strong>${escapeHtml(i.debtor)}</strong></p>
<p>Oznamujeme Vám, že pohledávka <strong>${escapeHtml(i.case.reference)}</strong>, jejíž zůstatek činí
<strong>${formatMoney(i.case.balance, i.case.currency, "CS")}</strong>, byla smlouvou o postoupení postoupena
z věřitele <strong>${assignor}</strong> na nového věřitele <strong>${assignee}</strong>.</p>
<p>Od doručení tohoto oznámení plňte svůj dluh výhradně novému věřiteli, společnosti ${assignee}.</p>
<p>Oznámení odpovídá dohodě ${escapeHtml(i.dealVersionId)} uzavřené v Debtorii.</p>

<div class="signature-block">
  <div class="signer"><p>Za nového věřitele: ${assignee}</p></div>
</div>`;
  return { title, html: renderLayout(title, body, "CS") };
}
