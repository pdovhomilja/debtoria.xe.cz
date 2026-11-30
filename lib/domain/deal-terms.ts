import { z } from "zod";
import type { DealSide, DealType } from "@prisma/client";
import { sha256hex } from "@/lib/ids";

// The terms of one DealVersion (spec §5). Everything a side approves is in here, so any change to
// price, balance, parties, fee schedule, payers, package scope or document versions changes the hash
// and makes a new version. Money is a decimal string with two places, never a Number.
export type DealTerms = {
  type: DealType;
  case: { id: string; reference: string; balance: string; currency: string };
  parties: { owner: { orgId: string; legalName: string }; counterparty: { orgId: string; legalName: string } };
  price: { amount: string; currency: string } | null; // SELL
  collection: CollectionTerms | null; // COLLECT: what the agency proposed (C02)
  packageDocVersionIds: string[]; // handover package
  conditions: string[]; // effectiveness conditions (CONDITIONS below)
  documentVersionIds: string[]; // document versions the terms rely on (e.g. shared redacted copies)
  feeScheduleVersionId: string;
  payers: { side: DealSide; orgId: string; amount: string; currency: string }[];
};

// COLLECT terms (C02): the agency's share of what it recovers, its fixed costs, the scope of the work
// and how long the mandate runs. Deals proposed before C02 carry only commissionPct.
export const COLLECT_SCOPES = ["AMICABLE", "AMICABLE_PLUS_LEGAL"] as const;
export type CollectionTerms = {
  commissionPct: string;
  fixedCosts?: { amount: string; currency: string } | null;
  scope?: (typeof COLLECT_SCOPES)[number] | null;
  durationDays?: number | null;
};

// What makes the deal effective after both approvals: the handover steps of spec §6 (U3).
export const CONDITIONS: Record<DealType, string[]> = {
  COLLECT: ["PACKAGE_HANDED_OVER", "MANDATE_SIGNED", "FEE_INVOICED"],
  SELL: ["PACKAGE_HANDED_OVER", "ASSIGNMENT_SIGNED", "PURCHASE_PRICE_CONFIRMED", "COMPLETION_VERIFIED"],
};

const MONEY = z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/);
const IDS = z.array(z.string().min(1)).max(100).default([]);

// What a side proposes; the rest of the terms is read from the case, the parties and the config.
export const proposalSchema = z.strictObject({
  price: MONEY.optional(),
  commissionPct: MONEY.optional(),
  fixedCosts: MONEY.optional(),
  scope: z.enum(COLLECT_SCOPES).optional(),
  durationDays: z.number().int().min(1).max(3650).optional(),
  currency: z.enum(["CZK", "EUR"]).default("CZK"),
  packageDocVersionIds: IDS,
  documentVersionIds: IDS,
});
export type Proposal = z.infer<typeof proposalSchema>;

// "1234.5" → "1234.50" by string, so no floating point touches money.
export function money2(v: string): string {
  const [int, frac = ""] = v.split(".");
  return `${BigInt(int)}.${frac.padEnd(2, "0")}`;
}

// The negotiable part of the terms: SELL needs a price, COLLECT a commission (plus optional fixed
// costs, scope and duration, never on SELL). ID lists are sorted so their order is not a change.
export function negotiable(type: DealType, p: Proposal): Pick<DealTerms, "price" | "collection" | "packageDocVersionIds" | "documentVersionIds"> | null {
  const collectOnly = p.fixedCosts !== undefined || p.scope !== undefined || p.durationDays !== undefined;
  if (type === "SELL" ? !p.price || p.commissionPct || collectOnly : !p.commissionPct || p.price) return null;
  if (p.commissionPct && Number(p.commissionPct) > 100) return null;
  return {
    price: p.price ? { amount: money2(p.price), currency: p.currency } : null,
    collection: p.commissionPct
      ? {
          commissionPct: money2(p.commissionPct),
          fixedCosts: p.fixedCosts ? { amount: money2(p.fixedCosts), currency: p.currency } : null,
          scope: p.scope ?? null,
          durationDays: p.durationDays ?? null,
        }
      : null,
    packageDocVersionIds: [...new Set(p.packageDocVersionIds)].sort(),
    documentVersionIds: [...new Set(p.documentVersionIds)].sort(),
  };
}

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.keys(v)
        .sort()
        .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
    );
  }
  return v;
}

export function termsHash(terms: DealTerms): string {
  return sha256hex(JSON.stringify(canonical(terms)));
}

// How a firm is named to the other side before U2 (spec §7): stable, and not its database ID.
export function orgPseudonym(orgId: string): string {
  return `ID-${sha256hex(`org:${orgId}`).slice(0, 6).toUpperCase()}`;
}
