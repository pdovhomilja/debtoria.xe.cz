import type { AppEnvironment } from "@prisma/client";
import { guardAudited, type GuardFailure } from "@/lib/services/guard";

// Stub (A04): only the policy check. Real orders arrive with A10/B-stage tickets.
export async function placeOrder(
  userId: string | null,
  orgId: string,
  environment: AppEnvironment,
): Promise<GuardFailure | { ok: false; code: "NOT_IMPLEMENTED" }> {
  const allowed = await guardAudited(userId, "order.place", { kind: "org", orgId }, environment);
  if (!allowed.ok) return allowed;
  return { ok: false, code: "NOT_IMPLEMENTED" };
}
