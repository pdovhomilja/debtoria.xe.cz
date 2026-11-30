import { notFound, redirect } from "next/navigation";
import { getSession } from "@/lib/auth/session";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { resolveDocumentLink } from "@/lib/services/document-links";
import { Card } from "@/components/ui";

// The QR on a document version opens here (proxy adds the locale to APP_URL/q/<token>). It only
// sends the reader to their next step and shows nothing about the case.
export default async function DocumentLinkPage({ params }: PageProps<"/[locale]/q/[token]">) {
  const { locale, token } = await params;
  if (!isLocale(locale)) notFound();

  const session = await getSession();
  const where = await resolveDocumentLink(session?.user.id ?? null, token);
  if (where.kind === "login") redirect(`/${locale}/login`);
  if (where.kind === "card") redirect(`/${locale}/panel/pripady/${where.caseId}`);
  if (where.kind === "work") redirect(`/${locale}/agency/cases/${where.caseId}`);
  if (where.kind === "debtor") redirect(`/${locale}/d/${token}`);

  const dict = await getDictionary(locale);
  const key = where.kind === "superseded" ? "qr.superseded" : "qr.denied";
  return (
    <div className="flex flex-1 flex-col bg-paper text-ink">
      <nav className="flex border-b border-rule">
        <span className="px-5 py-4 font-display text-lg font-medium tracking-[-0.01em]">{t(dict, "common.appName", {}, locale)}</span>
      </nav>
      <main className="mx-auto w-full max-w-3xl px-6 py-12">
        <Card>
          <h1 className="mb-2 font-display text-xl font-medium tracking-[-0.01em]">{t(dict, `${key}.title`, {}, locale)}</h1>
          <p className="text-sm text-ink/70">{t(dict, `${key}.body`, {}, locale)}</p>
        </Card>
      </main>
    </div>
  );
}
