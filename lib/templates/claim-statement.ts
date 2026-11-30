import type { Balance } from "@/lib/domain/balance";
import type { InterestMode, ItemInterest } from "@/lib/domain/interest";
import { formatDate, formatMoney, formatNumber } from "./layout";
import { escapeHtml } from "./escape";

// Výpis pohledávky (B06, spec §11, kind STATEMENT): the claim items, the interest calculation with its
// method and the balance, exactly as the case card computes them. CS only. The inputs are the
// version's inputsSnapshot: rendering them again gives the same document.

export type DocumentInputs = {
  asOf: string;
  reference: string;
  currency: string;
  creditor: { name: string; vatId: string | null };
  debtor: { name: string; vatId: string | null; address: { street: string; city: string; zip: string } };
  interest: {
    mode: InterestMode;
    basis: number;
    order: "BUSINESS" | "CONSUMER" | "PRINCIPAL_ONLY";
    orderReason: string | null;
    items: ItemInterest[];
  };
  balance: Balance; // haléře
  // The case's current document versions (not superseded, other types) at generation time (B08).
  caseFile: { id: string; docType: string; version: number; origin: "GENERATED" | "UPLOADED" | "REDACTED_FLATTENED" | "ISSUED_BY_ATTORNEY"; createdAt: string }[];
  // What went out to the debtor: accepted dispatches of the case's documents, oldest first (B09).
  dispatches: { documentVersionId: string; docType: string; channel: "EMAIL" | "SMS"; recipient: string; contentSha256: string; at: string }[];
};

const MODE: Record<InterestMode, string> = {
  NONE: "Bez úroku",
  STATUTORY: "Zákonný úrok z prodlení (NV 351/2013 Sb.: repo sazba ČNB k 1. dni pololetí, v němž prodlení začalo, + 8 p. b.)",
  CONTRACTUAL: "Smluvní sazba",
};
const ORDER: Record<DocumentInputs["interest"]["order"], string> = {
  BUSINESS: "§ 1932 odst. 1 OZ: náklady, úrok z prodlení, úrok, jistina",
  CONSUMER: "§ 1932 odst. 2 OZ (spotřebitel): náklady, jistina, úrok, úrok z prodlení",
  PRINCIPAL_ONLY: "Jen na jistinu (dlužník určil, věřitel souhlasí)",
};

const kc = (h: number) => `${Math.trunc(h / 100)}.${String(h % 100).padStart(2, "0")}`;
export const money = (h: number, currency: string) => formatMoney(kc(h), currency, "CS");
export const date = (d: string) => formatDate(new Date(`${d}T12:00:00Z`), "CS");
const rate = (pct: string) => `${formatNumber(pct, "CS")} %`;

export function methodLine(i: DocumentInputs["interest"]): string {
  return `Úrok: ${MODE[i.mode]}. Rok = ${i.basis} dní, zaokrouhleno až na konci na haléře.`;
}

export function partiesHtml(inputs: DocumentInputs): string {
  const d = inputs.debtor;
  return `<p>Věřitel: <strong>${escapeHtml(inputs.creditor.name)}</strong>${inputs.creditor.vatId ? `, ${escapeHtml(inputs.creditor.vatId)}` : ""}</p>
<p>Dlužník: <strong>${escapeHtml(d.name)}</strong>${d.vatId ? `, ${escapeHtml(d.vatId)}` : ""}, ${escapeHtml(d.address.street)}, ${escapeHtml(d.address.zip)} ${escapeHtml(d.address.city)}</p>`;
}

export function claimStatement(inputs: DocumentInputs): { title: string; body: string } {
  const { interest: iv, balance: b, currency } = inputs;
  const rows = iv.items
    .map((i) => {
      const r = i.rate && !i.missingRate ? i.rate : null;
      const formula = r && i.segments.length > 0 ? i.segments.map((s) => `${money(s.principal, currency)} × ${rate(r.ratePct)} × ${s.days} / ${iv.basis}`).join(" + ") : "–";
      return `<tr>
  <td>${escapeHtml(i.sourceId ?? inputs.reference)}</td>
  <td>${i.dueDate ? date(i.dueDate) : "–"}</td>
  <td class="num">${money(i.principal, currency)}</td>
  <td>${i.delayFrom ? date(i.delayFrom) : "–"}</td>
  <td class="num">${i.days}</td>
  <td>${r ? `${rate(r.ratePct)}${r.repoPct ? ` (repo ${rate(r.repoPct)} + 8 p. b.)` : ""}, zdroj: ${escapeHtml(r.source)}` : "–"}</td>
  <td>${formula}</td>
  <td class="num" data-field="item-interest">${money(i.interest, currency)}</td>
  <td class="num">${money(i.costs, currency)}</td>
</tr>`;
    })
    .join("\n");
  const total = (label: string, field: string, h: number) => `<tr><th>${label}</th><td class="num" data-field="${field}">${money(h, currency)}</td></tr>`;

  const body = `<h1>Výpis pohledávky</h1>
<p>Případ: <strong>${escapeHtml(inputs.reference)}</strong>, stav ke dni ${date(inputs.asOf)}</p>
${partiesHtml(inputs)}
<h2>Položky a úrok z prodlení</h2>
<table>
<tr><th>Faktura</th><th>Splatnost</th><th>Jistina</th><th>Prodlení od</th><th>Dní</th><th>Sazba ročně</th><th>Výpočet</th><th>Úrok z prodlení</th><th>§ 3 NV</th></tr>
${rows}
</table>
<p class="method">${methodLine(iv)}</p>
<p>Započtení plateb: ${ORDER[iv.order]}${iv.orderReason ? ` (${escapeHtml(iv.orderReason)})` : ""}</p>
<h2>Zbývá uhradit</h2>
<table>
${total("Jistina", "principal", b.principal)}
${total("Úrok z prodlení", "lateInterest", b.lateInterest)}
${total("Úrok", "interest", b.interest)}
${total("Náklady", "costs", b.costs)}
${total("Celkem", "total", b.total)}
${b.overpaid > 0 ? total("Přeplatek", "overpaid", b.overpaid) : ""}
</table>
<p>Sazbu, typ dlužníka a § 3 volí věřitel; Debtoria jen počítá a ukazuje postup.</p>`;
  return { title: `Výpis pohledávky ${inputs.reference}`, body };
}
