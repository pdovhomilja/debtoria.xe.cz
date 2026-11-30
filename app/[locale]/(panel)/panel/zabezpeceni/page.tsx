import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { requireCreditorOrg } from "@/lib/authz";
import { Security } from "./security";

export default async function SecurityPage({ params }: PageProps<"/[locale]/panel/zabezpeceni">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const { user } = await requireCreditorOrg();
  return <Security userId={user.id} dict={await getDictionary(locale)} locale={locale} back={`/${locale}/panel/zabezpeceni`} />;
}
