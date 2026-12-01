import Link from "next/link";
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
    <div className="flex flex-1 flex-col bg-paper text-ink">
      <header className="flex items-stretch border-b border-rule">
        <Link href={`/${locale}`} className="flex items-center px-5 py-4 font-display text-lg font-medium tracking-[-0.01em]">
          {t(dict, "common.appName", {}, locale)}
        </Link>
        <span className="hidden items-center border-l border-rule px-5 text-[12px] tracking-[0.04em] text-ink/70 sm:flex">
          {t(dict, "landing.title", {}, locale)}
        </span>
        <span className="ml-auto flex items-center border-l border-rule px-5 font-mono text-[12px] tracking-[0.06em]">
          0002 / {t(dict, "auth.login", {}, locale)}
        </span>
      </header>
      <div className="flex flex-1 flex-col justify-center gap-8 px-6 py-16 lg:px-14">
        <h1 className="font-display text-[clamp(40px,6vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">{t(dict, "mfa.loginTitle", {}, locale)}.</h1>
        <p className="max-w-xl text-sm text-ink/70">{t(dict, "mfa.loginIntro", {}, locale)}</p>
        <MfaLoginForm dict={dict} locale={locale} />
      </div>
    </div>
  );
}
