import { getSession } from "@/lib/auth/session";
import { env } from "@/lib/env";
import { identityProvider } from "@/lib/providers";
import { completeVerification } from "@/lib/services/identity";

// Where the identity provider sends the person back. The outcome (or the refusal reason) goes to
// the status screen; nothing here trusts the query beyond passing it to completeVerification.
export async function GET(request: Request) {
  const session = await getSession();
  if (!session) return Response.json({ error: "UNAUTHENTICATED" }, { status: 401 });

  const q = new URL(request.url).searchParams;
  const result = await completeVerification(
    session.user.id,
    { state: q.get("state") ?? "", code: q.get("code") ?? undefined, error: q.get("error") ?? undefined },
    env.APP_ENV,
    identityProvider(),
  );
  const outcome = result.ok ? result.status : result.code;
  const locale = session.user.locale.toLowerCase();
  return Response.redirect(new URL(`/${locale}/panel/overeni?result=${outcome}`, env.APP_URL), 303);
}
