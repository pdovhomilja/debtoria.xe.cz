import { createHash, randomBytes } from "node:crypto";
import type { AppEnvironment, MfaFactor, Prisma, UserRole } from "@prisma/client";
import { db } from "@/lib/db";
import { auditTx } from "@/lib/audit";
import { base32Encode, verifyTotp } from "./totp";

// E03: TOTP second factor. A person enrols on Zabezpečení (scan the otpauth:// QR, type one code);
// from then on a login needs a code (or a single-use recovery code) before the session counts, and
// guard() lets the person take binding actions and publish offers. Support needs it for every
// support action (lib/services/support.ts).

const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60 * 1000;
const RECOVERY_CODES = 10;
const ISSUER = "Debtoria";

type CodeFailure = { ok: false; code: "INVALID_CODE" | "RATE_LIMITED" };

const hashRecovery = (code: string) => createHash("sha256").update(code.toUpperCase().replace(/[^A-Z2-7]/g, "")).digest("hex");

const otpauthUri = (email: string, secret: string) => `otpauth://totp/${encodeURIComponent(`${ISSUER}:${email}`)}?secret=${secret}&issuer=${ISSUER}`;

function newRecoveryCode(): string {
  const raw = base32Encode(randomBytes(5)); // 8 characters
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

export async function startMfaEnrolment(
  userId: string,
): Promise<{ ok: true; secret: string; uri: string } | { ok: false; code: "ALREADY_ENABLED" | "NOT_FOUND" }> {
  const user = await db.user.findFirst({ where: { id: userId, deletedAt: null }, select: { email: true, mfaEnabled: true } });
  if (!user) return { ok: false, code: "NOT_FOUND" };
  if (user.mfaEnabled) return { ok: false, code: "ALREADY_ENABLED" };
  const secret = base32Encode(randomBytes(20));
  // A new secret replaces an unconfirmed one; the failure counter and lock stay.
  await db.mfaFactor.upsert({ where: { userId }, create: { userId, secret }, update: { secret, lastStep: null } });
  return { ok: true, secret, uri: otpauthUri(user.email, secret) };
}

// Checks one code against the factor under its row lock. Wrong codes count; the fifth locks the
// factor for 15 minutes, and while it is locked every code (valid or not) is refused. A TOTP step
// already accepted is refused, so a code works once. Recovery codes only where allowRecovery.
async function checkCode(
  tx: Prisma.TransactionClient,
  factor: MfaFactor,
  code: string,
  allowRecovery: boolean,
  environment: AppEnvironment,
): Promise<{ ok: true; recoveryUsed: boolean } | CodeFailure> {
  const now = new Date();
  if (factor.lockedUntil && factor.lockedUntil > now) return { ok: false, code: "RATE_LIMITED" };
  const clean = code.replace(/\s/g, "");
  const step = verifyTotp(factor.secret, clean, Math.floor(now.getTime() / 1000));
  if (step !== null && (factor.lastStep === null || step > factor.lastStep)) {
    await tx.mfaFactor.update({ where: { id: factor.id }, data: { failedCount: 0, lockedUntil: null, lastStep: step } });
    return { ok: true, recoveryUsed: false };
  }
  if (allowRecovery && step === null) {
    const used = await tx.mfaRecoveryCode.updateMany({ where: { userId: factor.userId, codeHash: hashRecovery(clean), usedAt: null }, data: { usedAt: now } });
    if (used.count === 1) {
      await tx.mfaFactor.update({ where: { id: factor.id }, data: { failedCount: 0, lockedUntil: null } });
      return { ok: true, recoveryUsed: true };
    }
  }
  const failures = factor.failedCount + 1;
  if (failures >= MAX_FAILURES) {
    await tx.mfaFactor.update({ where: { id: factor.id }, data: { failedCount: 0, lockedUntil: new Date(now.getTime() + LOCK_MS) } });
    await auditTx(tx, { actorId: factor.userId, action: "mfa.locked", entityType: "User", entityId: factor.userId, environment });
    return { ok: false, code: "RATE_LIMITED" };
  }
  await tx.mfaFactor.update({ where: { id: factor.id }, data: { failedCount: failures } });
  return { ok: false, code: "INVALID_CODE" };
}

async function lockedFactor(tx: Prisma.TransactionClient, userId: string): Promise<MfaFactor | null> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "MfaFactor" WHERE "userId" = ${userId} FOR UPDATE`;
  return rows.length ? tx.mfaFactor.findUnique({ where: { id: rows[0].id } }) : null;
}

// The first valid code turns MFA on, issues the recovery codes (returned once, stored as hashes) and
// marks the session it came from as having passed the second factor.
export async function confirmMfaEnrolment(
  userId: string,
  code: string,
  sessionId: string | null,
  environment: AppEnvironment,
): Promise<{ ok: true; recoveryCodes: string[] } | CodeFailure | { ok: false; code: "NOT_STARTED" | "ALREADY_ENABLED" }> {
  return db.$transaction(async (tx) => {
    const factor = await lockedFactor(tx, userId);
    if (!factor) return { ok: false, code: "NOT_STARTED" } as const;
    if (factor.confirmedAt) return { ok: false, code: "ALREADY_ENABLED" } as const;
    const checked = await checkCode(tx, factor, code, false, environment);
    if (!checked.ok) return checked;
    const now = new Date();
    const recoveryCodes = Array.from({ length: RECOVERY_CODES }, newRecoveryCode);
    await tx.mfaFactor.update({ where: { id: factor.id }, data: { confirmedAt: now } });
    await tx.user.update({ where: { id: userId }, data: { mfaEnabled: true } });
    await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
    await tx.mfaRecoveryCode.createMany({ data: recoveryCodes.map((c) => ({ userId, codeHash: hashRecovery(c) })) });
    if (sessionId) await tx.session.updateMany({ where: { id: sessionId, userId }, data: { mfaVerifiedAt: now } });
    await auditTx(tx, { actorId: userId, action: "mfa.enrolled", entityType: "User", entityId: userId, environment });
    return { ok: true, recoveryCodes };
  });
}

// Second login step: a TOTP or recovery code completes the signed-in session.
export async function completeMfaLogin(
  sessionId: string,
  code: string,
  environment: AppEnvironment,
): Promise<{ ok: true; userId: string; role: UserRole } | CodeFailure | { ok: false; code: "NOT_FOUND" }> {
  const session = await db.session.findUnique({ where: { id: sessionId }, select: { userId: true, expiresAt: true, user: { select: { role: true, mfaEnabled: true } } } });
  if (!session || session.expiresAt < new Date() || !session.user.mfaEnabled) return { ok: false, code: "NOT_FOUND" };
  return db.$transaction(async (tx) => {
    const factor = await lockedFactor(tx, session.userId);
    if (!factor?.confirmedAt) return { ok: false, code: "NOT_FOUND" } as const;
    const checked = await checkCode(tx, factor, code, true, environment);
    if (!checked.ok) return checked;
    await tx.session.update({ where: { id: sessionId }, data: { mfaVerifiedAt: new Date() } });
    await auditTx(tx, {
      actorId: session.userId,
      action: checked.recoveryUsed ? "mfa.recovery_used" : "mfa.verified",
      entityType: "User",
      entityId: session.userId,
      environment,
    });
    return { ok: true, userId: session.userId, role: session.user.role };
  });
}

// What Zabezpečení shows: MFA on (and how many recovery codes are left), or the unconfirmed secret
// to scan. Reads only.
export async function mfaStatus(
  userId: string,
): Promise<{ enabled: true; recoveryLeft: number } | { enabled: false; pending: { secret: string; uri: string } | null }> {
  const user = await db.user.findUniqueOrThrow({ where: { id: userId }, select: { email: true, mfaEnabled: true, mfaFactor: { select: { secret: true } } } });
  if (user.mfaEnabled) return { enabled: true, recoveryLeft: await db.mfaRecoveryCode.count({ where: { userId, usedAt: null } }) };
  if (!user.mfaFactor) return { enabled: false, pending: null };
  return { enabled: false, pending: { secret: user.mfaFactor.secret, uri: otpauthUri(user.email, user.mfaFactor.secret) } };
}
