import type { AppEnvironment } from "@prisma/client";
import { guardAudited, type GuardFailure } from "@/lib/services/guard";

// Stub (A04): only the policy check. The real approval arrives with A15/A16.
export async function approveDeal(
  userId: string | null,
  caseId: string,
  environment: AppEnvironment,
): Promise<GuardFailure | { ok: false; code: "NOT_IMPLEMENTED" }> {
  const allowed = await guardAudited(userId, "deal.approve", { kind: "case", caseId }, environment);
  if (!allowed.ok) return allowed;
  return { ok: false, code: "NOT_IMPLEMENTED" };
}
