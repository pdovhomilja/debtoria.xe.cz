import type { AppEnvironment } from "@prisma/client";
import { withAudit } from "@/lib/audit";
import { guard, type GuardFailure } from "@/lib/services/guard";
import type { Action } from "@/lib/domain/policy";

type Stub = Promise<GuardFailure | { ok: false; code: "NOT_IMPLEMENTED" }>;

// A refusal for a missing identity is recorded, so support can see who tried to bind a firm unverified.
async function guarded(userId: string | null, action: Action, target: Parameters<typeof guard>[2], environment: AppEnvironment): Stub {
  const allowed = await guard(userId, action, target);
  if (!allowed.ok) {
    if (allowed.code === "IDENTITY_REQUIRED") {
      await withAudit(async () => ({
        result: undefined,
        audit: {
          actorId: userId ?? undefined,
          action: `${action}.refused`,
          entityType: target.kind === "case" ? "Case" : "Organization",
          entityId: target.kind === "case" ? target.caseId : target.orgId,
          reason: allowed.code,
          environment,
        },
      }));
    }
    return allowed;
  }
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
