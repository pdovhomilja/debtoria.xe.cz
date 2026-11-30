import type { DebtorType, Prisma } from "@prisma/client";

// U1 assessment grant (spec §6, §7, T08). Pure rules; lib/services/access-grants.ts and guard() apply them.

const DAY = 24 * 60 * 60 * 1000;

// The debtor fields an owner may put into a grant. The debtor's e-mail and phone never cross:
// communication stays in the channel.
export const DEBTOR_FIELDS = ["name", "vatId", "address"] as const;
export type DebtorField = (typeof DEBTOR_FIELDS)[number];

// The generated "Výpis pro posouzení" carries the debtor fields of one grant: it is read only through
// that grant, never put into another grant or attached in a channel.
export const ASSESSMENT_SHEET_TYPE = "assessment-sheet";

// What an owner may share (grant scope, channel attachment): a current flattened copy that support
// approved (A14). Never an original, never a copy awaiting review or rejected, never an assessment sheet.
export const SHAREABLE_REDACTED = {
  visibility: "SHARED_REDACTED",
  origin: "REDACTED_FLATTENED",
  reviewedAt: { not: null },
  supersededAt: null,
  docType: { not: ASSESSMENT_SHEET_TYPE },
} satisfies Prisma.DocumentVersionWhereInput;

// The terms the grantee accepts. A change of the text is a new version; an acceptance names the
// version it was shown, and an outdated one is refused.
export const ASSESSMENT_TERMS = {
  version: "u1-terms@1",
  cs: "Podklady použijeme jen k posouzení této nabídky, nebudeme je kopírovat ani předávat dál a dlužníka nebudeme kontaktovat mimo Debtorii. Přístup končí uplynutím lhůty nebo odvoláním.",
  en: "We will use the materials only to assess this offer, will not copy or pass them on, and will not contact the debtor outside Debtoria. Access ends when the period runs out or the owner revokes it.",
} as const;

type GrantState = { ownerApprovedAt: Date | null; granteeAcceptedAt: Date | null; validUntil: Date; revokedAt: Date | null };
export type GrantStatus = "AWAITING_GRANTEE" | "IN_FORCE" | "EXPIRED" | "REVOKED";

// In force = both sides signed, not revoked, not past validUntil. The reader's identity and
// membership in the grantee firm are checked separately on every read (guard / readAssessment).
export function grantStatus(g: GrantState, now: Date): GrantStatus {
  if (g.revokedAt) return "REVOKED";
  if (g.validUntil.getTime() <= now.getTime()) return "EXPIRED";
  return g.ownerApprovedAt && g.granteeAcceptedAt ? "IN_FORCE" : "AWAITING_GRANTEE";
}

// The same rule as a query, for loading grants in force.
export const inForceWhere = (now: Date) =>
  ({ ownerApprovedAt: { not: null }, granteeAcceptedAt: { not: null }, revokedAt: null, validUntil: { gt: now } }) satisfies Prisma.AccessGrantWhereInput;

export const latestValidUntil = (now: Date, u1MaxDays: number) => new Date(now.getTime() + u1MaxDays * DAY);

export type AssessmentDebtor = { type: DebtorType; countryCode: string; name?: string; vatId?: string | null; address?: unknown };

// What the grantee sees of the debtor: type and country always, the rest only if granted.
export function assessmentDebtor(
  d: { type: DebtorType; countryCode: string; name: string; vatId: string | null; address: unknown },
  fields: readonly string[],
): AssessmentDebtor {
  const out: AssessmentDebtor = { type: d.type, countryCode: d.countryCode };
  for (const k of DEBTOR_FIELDS) if (fields.includes(k)) out[k] = d[k] as never;
  return out;
}

// D05, after a sale. The seller's ARCHIVE_READONLY right was granted in the completion's transaction:
// its archive holds only what existed up to that moment, never what the buyer does afterwards.
export const upTo = (until: Date) => ({ createdAt: { lte: until } });

// The buyer of a case (its OWNER right came from the sale at purchasedAt) sees, of the channels opened
// before the purchase, only the winning one (its own); channels opened later are on its own offers (the
// completion closes the seller's listings). The same rule bounds a reseller's archive to its own channels.
export function buyerSeesChannel(ch: { counterpartyOrgId: string; createdAt: Date }, buyerOrgId: string, purchasedAt: Date | null): boolean {
  return !purchasedAt || ch.counterpartyOrgId === buyerOrgId || ch.createdAt >= purchasedAt;
}
