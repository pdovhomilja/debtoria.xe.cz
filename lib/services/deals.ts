import { guard, type GuardFailure } from "@/lib/services/guard";

// Stub (A04): only the policy check. The real approval arrives with A15/A16.
export async function approveDeal(
  userId: string | null,
  caseId: string,
): Promise<GuardFailure | { ok: false; code: "NOT_IMPLEMENTED" }> {
  const allowed = await guard(userId, "deal.approve", { kind: "case", caseId });
  if (!allowed.ok) return allowed;
  return { ok: false, code: "NOT_IMPLEMENTED" };
}
