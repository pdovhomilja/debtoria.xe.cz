import { expect } from "vitest";

// The raw-key guard of U02, shared with U08: what a person reads on a screen must not be a dictionary
// key, an enum or a legacy snake_case value.

// What a person reads: the text between tags (no attributes, URLs or class names), spaces normalised.
export const text = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
// E-mail addresses and file names are data, not labels: the key pattern would read "u02.test" as one.
export const withoutData = (t: string) => t.replace(/\S+@\S+/g, " ").replace(/\S+\.(?:pdf|png|jpe?g)\b/gi, " ");

// t() returns the key itself when it is missing, so any dotted word (two parts or more) is a leak;
// parts of one letter are abbreviations (s.r.o.), not keys.
// Upper-case words of three letters or more are enums unless they are one of the abbreviations a
// person writes (currency codes, PDF, SMS, AML, file formats); lower snake_case is a legacy enum value.
// The three modules are product names written in capitals in the dictionaries (spec, "the panel").
export const ABBREVIATIONS = new Set(["CZK", "EUR", "PDF", "PNG", "JPEG", "SMS", "GDPR", "IOU", "VAT", "DPH", "IČO", "DIČ", "ČAK", "AML", "CSV", "JSON", "SPRAVOVAT", "VYMÁHAT", "PRODAT", "MANAGE", "COLLECT", "SELL"]);
const LEAKS: [string, RegExp][] = [
  ["dictionary key", /\b[a-z][a-zA-Z0-9]+(?:\.[a-zA-Z][a-zA-Z0-9-]+)+\b/],
  ["wizard key", /wizard\./],
  ["enum", /(?<![\p{L}\d-])\p{Lu}{3,}(?:_[\p{Lu}\d]+)*(?![\p{L}\d-])/gu],
  ["snake_case value", /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/],
];

export function expectHuman(html: string, where: string) {
  const t = withoutData(text(html));
  for (const [what, re] of LEAKS) {
    const found = [...t.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`))].map((m) => m[0]).filter((w) => !ABBREVIATIONS.has(w));
    expect(found, `${what} on ${where}`).toEqual([]);
  }
}
