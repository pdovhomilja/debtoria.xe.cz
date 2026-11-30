import { renderLayout, formatMoney } from "./layout";
import { escapeHtml } from "./escape";

// Smlouva o postoupení pohledávky (D03): generated in the SELL handover from the agreed deal version
// and signed in the sandbox by the two people who approved it. The claim is named by its reference
// and balance; its documents are the handed-over package.
export interface AssignmentContractInputs {
  dealVersionId: string;
  n: number;
  termsHash: string;
  assignor: string;
  assignee: string;
  case: { reference: string; balance: string; currency: string };
  price: { amount: string; currency: string };
  packageSize: number;
}

export function assignmentContract(i: AssignmentContractInputs): { title: string; html: string } {
  const title = "Smlouva o postoupení pohledávky";
  const assignor = escapeHtml(i.assignor);
  const assignee = escapeHtml(i.assignee);
  const body = `
<h1>${title}</h1>
<p>Postupitel: <strong>${assignor}</strong><br />
Postupník: <strong>${assignee}</strong></p>

<h2>Článek I — Předmět smlouvy</h2>
<p>Postupitel postupuje postupníkovi pohledávku <strong>${escapeHtml(i.case.reference)}</strong>, jejíž zůstatek
ke dni dohody činí <strong>${formatMoney(i.case.balance, i.case.currency, "CS")}</strong>, se všemi právy s ní spojenými.</p>

<h2>Článek II — Úplata</h2>
<p>Postupník zaplatí postupiteli úplatu <strong>${formatMoney(i.price.amount, i.price.currency, "CS")}</strong>
přímo, mimo platformu. Platforma úplatu nepřijímá ani nezprostředkovává; obě strany potvrdí její výši
a doklad o zaplacení ověří podpora.</p>

<h2>Článek III — Podklady a oznámení dlužníkovi</h2>
<p>Postupitel předává postupníkovi balíček podkladů o ${i.packageSize} dokumentech uvedených v dohodě.
Postoupení oznámí dlužníkovi postupník oznámením, které mu platforma připraví po dokončení prodeje.</p>

<h2>Článek IV — Uzavření</h2>
<p>Smlouva odpovídá verzi ${i.n} dohody (${escapeHtml(i.dealVersionId)}, otisk ${escapeHtml(i.termsHash)}),
kterou obě strany schválily v Debtorii, a je podepsána kvalifikovaným podpisem.</p>

<div class="signature-block">
  <div class="signer"><p>Za postupitele: ${assignor}</p></div>
  <div class="signer"><p>Za postupníka: ${assignee}</p></div>
</div>`;
  return { title, html: renderLayout(title, body, "CS") };
}
