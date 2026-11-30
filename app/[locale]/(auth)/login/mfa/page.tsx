import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { MfaLoginForm } from "./mfa-form";

// E03 second login step for a person with MFA: the session counts only after this code.
export default async function MfaLoginPage({ params }: PageProps<"/[locale]/login/mfa">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const dict = await getDictionary(locale);
  return (
    <div className="flex flex-1 flex-col justify-center gap-8 bg-paper px-6 py-16 text-ink lg:px-14">
      <h1 className="font-display text-[clamp(40px,6vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{t(dict, "mfa.loginTitle", {}, locale)}.</h1>
      <p className="max-w-xl text-sm text-ink/70">{t(dict, "mfa.loginIntro", {}, locale)}</p>
      <MfaLoginForm dict={dict} locale={locale} />
    </div>
  );
}
