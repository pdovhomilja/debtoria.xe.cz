// QR Platba (SPAYD 1.0, Česká bankovní asociace): the payment the debtor's bank app fills in from the
// QR on the debtor page (B10). The payee's own account; Debtoria never holds the money (spec §3 rule 4).

export type SpaydInput = {
  iban: string;
  amount: number; // haléře
  currency: string;
  vs: string | null;
  message: string;
};

const clean = (iban: string) => iban.replace(/\s+/g, "").toUpperCase();

export function spayd(p: SpaydInput): string {
  const amount = `${Math.trunc(p.amount / 100)}.${String(p.amount % 100).padStart(2, "0")}`;
  const parts = ["SPD", "1.0", `ACC:${clean(p.iban)}`, `AM:${amount}`, `CC:${p.currency}`, `MSG:${p.message.slice(0, 60).replaceAll("*", "%2A")}`];
  if (p.vs) parts.push(`X-VS:${p.vs}`);
  return parts.join("*");
}

// The variable symbol of a case: the digits of its reference (CZ-2026-000123 → 2026000123), at most 10.
export function variableSymbol(reference: string): string | null {
  const digits = reference.replace(/\D/g, "");
  return digits ? digits.slice(-10) : null;
}

// ISO 13616 mod-97 check of an IBAN.
export function isIban(value: string): boolean {
  const iban = clean(value);
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rest = 0;
  for (const d of digits) rest = (rest * 10 + Number(d)) % 97;
  return rest === 1;
}
