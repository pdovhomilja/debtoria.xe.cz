import type { GuardFailure } from "@/lib/services/guard";

const STATUS: Record<GuardFailure["code"], number> = { UNAUTHENTICATED: 401, FORBIDDEN: 403, NOT_FOUND: 404, IDENTITY_REQUIRED: 403, REPRESENTATION_REQUIRED: 403, MFA_REQUIRED: 403 };

// A refusal answers with its code only, never case data.
export function refusal(failure: GuardFailure): Response {
  return Response.json({ error: failure.code }, { status: STATUS[failure.code] });
}
