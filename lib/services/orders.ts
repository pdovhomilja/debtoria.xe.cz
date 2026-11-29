import { guard, type GuardFailure } from "@/lib/services/guard";

// Stub (A04): only the policy check. Real orders arrive with A10/B-stage tickets.
export async function placeOrder(
  userId: string | null,
  orgId: string,
): Promise<GuardFailure | { ok: false; code: "NOT_IMPLEMENTED" }> {
  const allowed = await guard(userId, "order.place", { kind: "org", orgId });
  if (!allowed.ok) return allowed;
  return { ok: false, code: "NOT_IMPLEMENTED" };
}
