import "server-only";
import { cookies } from "next/headers";
import { db } from "@/lib/db";
import type { Agency, Membership, Organization, User } from "@prisma/client";

const COOKIE_NAME = "session";
const MAX_AGE_SECONDS = 60 * 60 * 24 * 30; // 30 days

export type SessionCtx = {
  sessionId: string;
  user: User;
  membership: (Membership & { organization: Organization & { agency: Agency | null } }) | null;
};

export async function createSession(userId: string): Promise<void> {
  const expiresAt = new Date(Date.now() + MAX_AGE_SECONDS * 1000);
  const session = await db.session.create({ data: { userId, expiresAt } });

  const cookieStore = await cookies();
  cookieStore.set(COOKIE_NAME, session.id, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: MAX_AGE_SECONDS,
  });
}

export async function getSession(): Promise<SessionCtx | null> {
  const cookieStore = await cookies();
  const sessionId = cookieStore.get(COOKIE_NAME)?.value;
  if (!sessionId) return null;

  const session = await db.session.findUnique({
    where: { id: sessionId },
    include: { user: true },
  });
  if (!session || session.expiresAt < new Date()) return null;
  // E03: a person with MFA is signed in only once this session passed the second step.
  if (session.user.mfaEnabled && !session.mfaVerifiedAt) return null;
  // U11: a deactivated person is signed out on the next request.
  if (session.user.deactivatedAt) return null;

  const membership = await db.membership.findFirst({
    where: { userId: session.userId },
    include: { organization: { include: { agency: true } } },
  });

  return { sessionId: session.id, user: session.user, membership: membership ?? null };
}

// The raw session cookie, also for a session still waiting for its second factor (E03 login step).
export async function currentSessionId(): Promise<string | null> {
  return (await cookies()).get(COOKIE_NAME)?.value ?? null;
}

export async function destroySession(): Promise<void> {
  const cookieStore = await cookies();
  const sessionId = cookieStore.get(COOKIE_NAME)?.value;
  if (sessionId) {
    await db.session.delete({ where: { id: sessionId } }).catch(() => {});
  }
  cookieStore.delete(COOKIE_NAME);
}
