import type { Locale } from "./locales";

const localeTags: Record<Locale, string> = {
  en: "en-US",
  de: "de-DE",
  cs: "cs-CZ",
  sk: "sk-SK",
  pl: "pl-PL",
  hu: "hu-HU",
  ru: "ru-RU",
  uk: "uk-UA",
};

export function fmtMoney(amount: string | number, currency: string, locale: Locale, fractionDigits?: number): string {
  const value = typeof amount === "string" ? Number(amount) : amount;
  return new Intl.NumberFormat(localeTags[locale], {
    style: "currency",
    currency,
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(value);
}

export function fmtDate(d: Date, locale: Locale): string {
  return new Intl.DateTimeFormat(localeTags[locale], {
    dateStyle: "medium",
  }).format(d);
}

export function fmtDateTime(d: Date, locale: Locale): string {
  return new Intl.DateTimeFormat(localeTags[locale], {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Europe/Prague",
  }).format(d);
}

// Percentages as people read them (U02): "20 %", "20,5 %" in Czech, "20.5%" in English. Takes the
// percentage itself (20, "20.50"), not a fraction.
export function fmtPct(value: string | number | { toString(): string }, locale: Locale): string {
  return new Intl.NumberFormat(localeTags[locale], { style: "percent", maximumFractionDigits: 2 }).format(Number(value.toString()) / 100);
}
