import Link from "next/link";
import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { moduleEnabled } from "@/lib/config";
import { Badge } from "@/components/ui";
import { SECTIONS } from "./sections";

export default async function PanelPage({ params }: PageProps<"/[locale]/panel">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const enabled = await Promise.all(SECTIONS.map((s) => moduleEnabled(s.module, env.APP_ENV)));

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">
        {t(dict, "panel.title", {}, locale)}.
      </h1>
      <ul className="grid gap-6 md:grid-cols-3">
        {SECTIONS.map((s, i) => (
          <li key={s.slug}>
            <Link
              href={`/${locale}/panel/${s.slug}`}
              className="flex h-full flex-col gap-4 rounded-[5px] border border-ink p-6 transition-colors hover:bg-ink hover:text-paper"
            >
              <span className="font-display text-[clamp(24px,3vw,40px)] font-medium tracking-[-0.02em]">
                {t(dict, `panel.sections.${s.module}.title`, {}, locale)}
              </span>
              <span className="text-sm opacity-70">{t(dict, `panel.sections.${s.module}.body`, {}, locale)}</span>
              {enabled[i] ? null : <Badge tone="warning">{t(dict, "panel.comingSoon", {}, locale)}</Badge>}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
