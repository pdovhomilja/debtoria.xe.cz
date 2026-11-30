import { z } from "zod";

// The case data a template may require (spec §11, B06). Generation is refused while any required field
// is missing from the confirmed case data: nothing is invented.

export const TEMPLATE_FIELDS = ["case.reference", "creditor.name", "debtor.name", "debtor.address", "claimItems", "interest"] as const;
export type TemplateField = (typeof TEMPLATE_FIELDS)[number];

// DocumentTemplate.requiredFields as stored.
export const requiredFieldsSchema = z.array(z.enum(TEMPLATE_FIELDS));

export type CaseFacts = {
  reference: string;
  creditor: { name: string };
  debtor: { name: string; address: unknown };
  items: { confirmed: boolean }[]; // claim items; confirmed = the user confirmed every value
  interestOk: boolean; // the calculation has a result (no MISSING_REPO_RATE)
};

const filled = (v: unknown) => typeof v === "string" && v.trim().length > 0;

const PRESENT: Record<TemplateField, (f: CaseFacts) => boolean> = {
  "case.reference": (f) => filled(f.reference),
  "creditor.name": (f) => filled(f.creditor.name),
  "debtor.name": (f) => filled(f.debtor.name),
  "debtor.address": (f) => {
    const a = f.debtor.address as Record<string, unknown> | null;
    return !!a && typeof a === "object" && filled(a.street) && filled(a.city) && filled(a.zip);
  },
  claimItems: (f) => f.items.length > 0 && f.items.every((i) => i.confirmed),
  interest: (f) => f.interestOk,
};

export function missingFields(required: readonly TemplateField[], facts: CaseFacts): TemplateField[] {
  return required.filter((field) => !PRESENT[field](facts));
}
