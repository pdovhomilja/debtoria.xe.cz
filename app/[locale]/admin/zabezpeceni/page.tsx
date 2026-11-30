import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { requireStaffForEnrolment } from "@/lib/authz";
import { Security } from "@/app/[locale]/(panel)/panel/zabezpeceni/security";

// E03: support and admin enrol here; every support action needs a confirmed second factor.
export default async function AdminSecurityPage({ params }: PageProps<"/[locale]/admin/zabezpeceni">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const { user } = await requireStaffForEnrolment();
  return <Security userId={user.id} dict={await getDictionary(locale)} locale={locale} back={`/${locale}/admin/zabezpeceni`} />;
}
