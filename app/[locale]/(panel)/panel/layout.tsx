import Link from "next/link";
import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { requireCreditorOrg } from "@/lib/authz";
import { logoutAction } from "@/lib/auth/actions";
import { LanguageSwitcher } from "@/components/language-switcher";
import { SECTIONS } from "./sections";
import { PanelTextsProvider } from "./panel-texts";

export default async function PanelLayout({ children, params }: LayoutProps<"/[locale]/panel">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();

  const { org } = await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const tp = (k: string) => t(dict, `panel.${k}`, {}, locale);
  const texts = {
    home: `/${locale}/panel`,
    notFound: { title: tp("notFound.title"), body: tp("notFound.body"), back: tp("notFound.back") },
    error: { title: tp("error.title"), body: tp("error.body"), retry: tp("error.retry"), back: tp("error.back") },
  };

  return (
    <div className="flex flex-1 flex-col bg-paper text-ink">
      <nav className="sticky top-0 z-40 flex items-stretch border-b border-rule bg-paper">
        <Link
          href={`/${locale}/panel`}
          className="flex items-center px-5 py-4 font-display text-lg font-medium tracking-[-0.01em]"
        >
          {t(dict, "common.appName", {}, locale)}
        </Link>
        <span className="hidden items-center border-l border-rule px-4 font-mono text-[11px] uppercase tracking-[0.14em] text-ink/70 md:flex">
          {org.legalName}
        </span>
        <div className="flex flex-1 items-center gap-x-5 overflow-x-auto whitespace-nowrap border-l border-rule px-4 text-[13px]">
          <Link href={`/${locale}/panel`} className="py-4 hover:text-accent">
            {t(dict, "common.nav.panel", {}, locale)}
          </Link>
          {SECTIONS.map((s) => (
            <Link key={s.slug} href={`/${locale}/panel/${s.slug}`} className="py-4 hover:text-accent">
              {t(dict, `panel.sections.${s.module}.title`, {}, locale)}
            </Link>
          ))}
          <Link href={`/${locale}/panel/overeni`} className="py-4 hover:text-accent">
            {t(dict, "common.nav.identity", {}, locale)}
          </Link>
          <Link href={`/${locale}/panel/zabezpeceni`} className="py-4 hover:text-accent">
            {t(dict, "common.nav.security", {}, locale)}
          </Link>
          <Link href={`/${locale}/panel/tarif`} className="py-4 hover:text-accent">
            {t(dict, "common.nav.tariff", {}, locale)}
          </Link>
          <Link href={`/${locale}/panel/balicky`} className="py-4 hover:text-accent">
            {t(dict, "common.nav.packages", {}, locale)}
          </Link>
        </div>
        <span className="hidden items-center border-l border-rule px-4 text-[12px] sm:flex">
          <LanguageSwitcher />
        </span>
        <form action={logoutAction} className="flex items-stretch border-l border-rule">
          <input type="hidden" name="locale" value={locale} />
          <button type="submit" className="px-4 text-[13px] hover:text-accent">
            {t(dict, "common.nav.logout", {}, locale)}
          </button>
        </form>
      </nav>
      <main className="flex flex-1 flex-col p-8">
        <PanelTextsProvider value={texts}>{children}</PanelTextsProvider>
      </main>
    </div>
  );
}
