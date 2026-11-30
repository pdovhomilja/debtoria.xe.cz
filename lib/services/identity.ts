import { createHash } from "node:crypto";
import type { AppEnvironment, IdentityStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx, withAudit } from "@/lib/audit";
import { fakeBankId } from "@/lib/providers/fakes/identity";
import type { IdentityCallback, IdentityProvider } from "@/lib/providers/types";
import { isSupport } from "@/lib/services/support";

// Person verification (spec §6): NOT_VERIFIED → IN_PROGRESS → VERIFIED | REJECTED; VERIFIED → SUSPENDED.
// Only a valid answer for the right user, the right login and the right environment sets VERIFIED (T04).

// The provider is chosen by env (PROVIDER_IDENTITY, `identityProvider()` in lib/providers) and passed
// in by the routes. Without one: the sandbox issuer in sandbox, nothing in production (off, not faked).
const defaultProvider = (environment: AppEnvironment): IdentityProvider | null =>
  environment === "sandbox" ? fakeBankId : null;

const hash = (v: string) => createHash("sha256").update(v).digest("hex");

export type IdentityView = { status: IdentityStatus; id?: string; environment?: AppEnvironment; verifiedAt?: Date | null };

// Current status: the settled row that is not superseded; else IN_PROGRESS while a login is pending.
export async function identityStatus(userId: string): Promise<IdentityView> {
  const settled = await db.identityVerification.findFirst({
    where: { userId, supersededAt: null, completedAt: { not: null } },
    orderBy: { completedAt: "desc" },
    select: { id: true, status: true, environment: true, verifiedAt: true },
  });
  if (settled) return settled;
  const pending = await db.identityVerification.findFirst({
    where: { userId, supersededAt: null, status: "IN_PROGRESS" },
    select: { id: true },
  });
  return pending ? { status: "IN_PROGRESS", id: pending.id } : { status: "NOT_VERIFIED" };
}

export async function startVerification(
  userId: string,
  environment: AppEnvironment,
  uiLocale: string,
  provider = defaultProvider(environment),
): Promise<{ ok: true; url: string } | { ok: false; code: "PROVIDER_UNAVAILABLE" | "ALREADY_VERIFIED" }> {
  if (!provider || provider.environment !== environment) return { ok: false, code: "PROVIDER_UNAVAILABLE" };
  // §6: out of VERIFIED there is only SUSPENDED. A new login could end in REJECTED and supersede it.
  if ((await identityStatus(userId)).status === "VERIFIED") return { ok: false, code: "ALREADY_VERIFIED" };
  const { url, state, nonce } = provider.start({ uiLocale });
  await withAudit(async (tx) => {
    const row = await tx.identityVerification.create({
      data: { userId, provider: provider.name, environment, stateHash: hash(state), nonceHash: hash(nonce) },
      select: { id: true },
    });
    return {
      result: row,
      audit: { actorId: userId, action: "identity.started", entityType: "IdentityVerification", entityId: row.id, identityVerificationId: row.id, environment },
    };
  });
  return { ok: true, url };
}

export type CompleteRefusal =
  | "UNKNOWN_STATE"
  | "STATE_USER_MISMATCH"
  | "ALREADY_USED"
  | "ENVIRONMENT_MISMATCH"
  | "PROVIDER_UNAVAILABLE"
  | "NONCE_MISMATCH"
  | "MALFORMED"
  | "BAD_SIGNATURE"
  | "BAD_ISSUER"
  | "BAD_AUDIENCE"
  | "EXPIRED";

export type CompleteResult =
  | { ok: true; status: "VERIFIED" | "REJECTED" }
  | { ok: false; code: CompleteRefusal | "OUTAGE" };

// The callback of a login started by startVerification. Every refusal writes an audit row with its
// reason and changes no verification row. An outage leaves the login IN_PROGRESS, so it can be retried.
export async function completeVerification(
  userId: string,
  callback: IdentityCallback,
  environment: AppEnvironment,
  provider = defaultProvider(environment),
): Promise<CompleteResult> {
  const row = await db.identityVerification.findUnique({ where: { stateHash: hash(callback.state ?? "") } });
  const entity = { entityType: "IdentityVerification", entityId: row?.id, environment, actorId: userId };

  const refuse = (code: CompleteRefusal | "OUTAGE", action = "identity.refused") =>
    withAudit(async () => ({ result: { ok: false as const, code }, audit: { ...entity, action, reason: code } }));

  if (!row) return refuse("UNKNOWN_STATE");
  if (row.userId !== userId) return refuse("STATE_USER_MISMATCH");
  if (row.completedAt || row.supersededAt || row.status !== "IN_PROGRESS") return refuse("ALREADY_USED");
  if (row.environment !== environment) return refuse("ENVIRONMENT_MISMATCH");
  if (!provider || provider.name !== row.provider) return refuse("PROVIDER_UNAVAILABLE");

  const answer = await provider.complete(callback);
  if (answer.environment !== environment) return refuse("ENVIRONMENT_MISMATCH");
  if (answer.kind === "OUTAGE") return refuse("OUTAGE", "identity.outage");
  if (answer.kind === "INVALID") return refuse(answer.reason);
  if (answer.kind === "TOKEN" && hash(answer.nonce) !== row.nonceHash) return refuse("NONCE_MISMATCH");

  const status = answer.kind === "TOKEN" ? "VERIFIED" : "REJECTED";
  const settled = await db.$transaction(async (tx) => {
    const now = new Date();
    // Single use: only the first callback to reach the pending row settles it.
    const won = await tx.identityVerification.updateMany({
      where: { id: row.id, completedAt: null, supersededAt: null },
      data:
        answer.kind === "TOKEN"
          ? { status, completedAt: now, verifiedAt: now, subjectRef: answer.subject }
          : { status, completedAt: now, reason: answer.reason },
    });
    if (won.count === 0) return false;
    // The latest answer becomes the current one; earlier logins of this user can no longer settle.
    await tx.identityVerification.updateMany({
      where: { userId, id: { not: row.id }, supersededAt: null },
      data: { supersededAt: now },
    });
    await auditTx(tx, {
      ...entity,
      action: status === "VERIFIED" ? "identity.verified" : "identity.rejected",
      identityVerificationId: row.id,
      reason: answer.kind === "REJECTED" ? answer.reason : undefined,
    });
    return true;
  });
  return settled ? { ok: true, status } : refuse("ALREADY_USED");
}

// §6: VERIFIED → SUSPENDED by support, with a reason. The person's next guarded call is refused
// (guard() reads the status on every request, T06); only a fresh verification makes them VERIFIED again.
export async function suspendIdentity(
  supportUserId: string,
  userId: string,
  reason: string,
  environment: AppEnvironment,
): Promise<{ ok: true } | { ok: false; code: "FORBIDDEN" | "REASON_REQUIRED" | "NOT_VERIFIED" }> {
  if (!(await isSupport(supportUserId))) return { ok: false, code: "FORBIDDEN" };
  const why = reason.trim();
  if (!why) return { ok: false, code: "REASON_REQUIRED" };
  const current = await identityStatus(userId);
  if (current.status !== "VERIFIED" || !current.id) return { ok: false, code: "NOT_VERIFIED" };
  return db.$transaction(async (tx) => {
    const moved = await tx.identityVerification.updateMany({
      where: { id: current.id, status: "VERIFIED", supersededAt: null },
      data: { status: "SUSPENDED", suspendedAt: new Date(), reason: why },
    });
    if (moved.count === 0) return { ok: false as const, code: "NOT_VERIFIED" as const };
    await auditTx(tx, {
      actorId: supportUserId,
      actorRole: "SUPPORT",
      action: "identity.suspended",
      entityType: "IdentityVerification",
      entityId: current.id,
      identityVerificationId: current.id,
      reason: why,
      environment,
    });
    return { ok: true as const };
  });
}
