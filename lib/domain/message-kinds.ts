import { z } from "zod";

// Channel messages before U1 (spec §7: "structured only"). Every kind has a closed shape with no
// string field a person could type into, so no contact or name can travel before the assessment.

// The fixed list of questions a counterparty may ask before U1 (keys; the wording lives in i18n).
export const QUESTIONS = ["DEBTOR_ACKNOWLEDGED", "PARTIAL_PAYMENTS", "PRIOR_COLLECTION", "DOCUMENTS_AVAILABLE", "DISPUTE_REASON"] as const;

const CURRENCY = z.enum(["CZK", "EUR"]);
const EMPTY = z.strictObject({});

const KINDS = {
  REQUEST_ASSESSMENT: EMPTY,
  // Price (SELL) or commission (COLLECT), at least one of the two.
  PROPOSE_TERMS: z
    .strictObject({ price: z.number().positive().optional(), commissionPct: z.number().positive().max(100).optional(), currency: CURRENCY })
    .refine((v) => v.price !== undefined || v.commissionPct !== undefined),
  ACCEPT: EMPTY,
  DECLINE: EMPTY,
  QUESTION: z.strictObject({ question: z.enum(QUESTIONS) }),
} as const;

export type StructuredType = keyof typeof KINDS;
export const STRUCTURED_TYPES = Object.keys(KINDS) as StructuredType[];

const INPUT = z.strictObject({ type: z.enum(STRUCTURED_TYPES as [StructuredType, ...StructuredType[]]), values: z.unknown().optional() });

export function parseStructured(
  input: unknown,
): { ok: true; type: StructuredType; values: Record<string, unknown> } | { ok: false; code: "INVALID_STRUCTURED" } {
  const outer = INPUT.safeParse(input);
  if (!outer.success) return { ok: false, code: "INVALID_STRUCTURED" };
  const values = KINDS[outer.data.type].safeParse(outer.data.values ?? {});
  if (!values.success) return { ok: false, code: "INVALID_STRUCTURED" };
  return { ok: true, type: outer.data.type, values: values.data as Record<string, unknown> };
}

// Contact-looking text in a free message after U1: e-mail, phone, IČ (8 digits), URL. A hit only
// moves the message up support's queue; support still decides every message.
const CONTACT = [
  /[^\s@]+@[^\s@]+\.[a-z]{2,}/i,
  /(\+\d{3}[\s-]?)?\d{3}[\s-]?\d{3}[\s-]?\d{3}/,
  /\bI[ČC]O?\b\.?:?\s*\d{8}\b|\b\d{8}\b/i,
  /\bhttps?:\/\/|\bwww\.|\b[a-z0-9-]+\.(cz|sk|com|eu|net|org)\b/i,
];

export function detectContact(text: string): boolean {
  return CONTACT.some((re) => re.test(text));
}
