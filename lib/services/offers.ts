import type { AppEnvironment } from "@prisma/client";
import { withAudit } from "@/lib/audit";
import { guardAudited, type GuardFailure, type GuardTarget } from "@/lib/services/guard";
import type { Action } from "@/lib/domain/policy";

type Stub = Promise<GuardFailure | { ok: false; code: "NOT_IMPLEMENTED" }>;

async function guarded(userId: string | null, action: Action, target: Exclude<GuardTarget, { kind: "document" }>, environment: AppEnvironment): Stub {
  const allowed = await guardAudited(userId, action, target, environment);
  if (!allowed.ok) return allowed;
  // Until A11/A15 write the real row: record the allowed decision with who acted and for whom.
  await withAudit(async () => ({
    result: undefined,
    audit: {
      actorId: userId!,
      action: `${action}.allowed`,
      entityType: target.kind === "case" ? "Case" : "Organization",
      entityId: target.kind === "case" ? target.caseId : target.orgId,
      environment,
      ...allowed.acting,
    },
  }));
  return { ok: false, code: "NOT_IMPLEMENTED" };
}

// Stub (A05): only the policy check. Offers arrive with A11. SELL needs a verified acting person;
// COLLECT is gated by the D4 entry rule (C01), so here it only checks the member role.
export function publishOffer(userId: string | null, caseId: string, type: "SELL" | "COLLECT", environment: AppEnvironment): Stub {
  return type === "SELL"
    ? guarded(userId, "offer.publishSell", { kind: "case", caseId }, environment)
    : guarded(userId, "offer.publishCollect", { kind: "case", caseId }, environment);
}

// Stub (A05): a buyer's binding offer, acting for its own firm. Real deals arrive with A15/A16.
export function placeBindingOffer(userId: string | null, orgId: string, environment: AppEnvironment): Stub {
  return guarded(userId, "offer.placeBinding", { kind: "org", orgId }, environment);
}
