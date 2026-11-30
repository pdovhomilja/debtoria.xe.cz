import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { requireAgencyMember } from "@/lib/authz";
import { Security } from "@/app/[locale]/(panel)/panel/zabezpeceni/security";

// E03: an agency's acting persons enrol here (proposals they confirm and binding offers need MFA).
export default async function AgencySecurityPage({ params }: PageProps<"/[locale]/agency/zabezpeceni">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const { user } = await requireAgencyMember();
  return <Security userId={user.id} dict={await getDictionary(locale)} locale={locale} back={`/${locale}/agency/zabezpeceni`} />;
}
