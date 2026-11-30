import { getSession } from "@/lib/auth/session";
import { env } from "@/lib/env";
import { isLocale } from "@/lib/i18n/locales";
import { identityProvider } from "@/lib/providers";
import { startVerification } from "@/lib/services/identity";

// POST from the status screen: opens a login at the identity provider (PROVIDER_IDENTITY; sandbox issuer by default).
export async function POST(request: Request) {
  const session = await getSession();
  if (!session) return Response.json({ error: "UNAUTHENTICATED" }, { status: 401 });

  const form = await request.formData();
  const asked = String(form.get("locale") ?? "");
  const locale = isLocale(asked) ? asked : session.user.locale.toLowerCase();
  const started = await startVerification(session.user.id, env.APP_ENV, locale, identityProvider());
  const to = started.ok ? started.url : `/${locale}/panel/overeni?result=${started.code}`;
  return Response.redirect(new URL(to, env.APP_URL), 303);
}
