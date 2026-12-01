import Link from "next/link";
import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDate, fmtMoney } from "@/lib/i18n/format";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { panelSection } from "@/lib/services/panel";
import { Badge, Card, Table } from "@/components/ui";
import { SECTIONS, SELL_VIEWS } from "../sections";

export default async function PanelSectionPage({
  params,
  searchParams,
}: PageProps<"/[locale]/panel/[section]">) {
  const { locale, section } = await params;
  if (!isLocale(locale)) notFound();
  const current = SECTIONS.find((s) => s.slug === section);
  if (!current) notFound();
  const { org } = await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const { enabled, cases } = await panelSection(org.id, current.module, env.APP_ENV);

  const viewParam = (await searchParams).view;
  const view = current.module === "sell" ? (SELL_VIEWS.find((v) => v.slug === viewParam) ?? SELL_VIEWS[0]) : null;

  return (
    <div className="flex flex-col gap-10">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">
        {t(dict, `panel.sections.${current.module}.title`, {}, locale)}.
      </h1>

      {!enabled ? (
        <Card className="border-signal-yellow">
          <Badge tone="warning">{t(dict, "panel.comingSoon", {}, locale)}</Badge>
          <p className="mt-2 text-sm text-ink/70">{t(dict, "panel.comingSoonBody", {}, locale)}</p>
        </Card>
      ) : (
        <>
          {view ? (
            <div className="flex gap-3" role="tablist">
              {SELL_VIEWS.map((v) => (
                <Link
                  key={v.slug}
                  role="tab"
                  aria-selected={v.slug === view.slug}
                  href={`/${locale}/panel/prodat?view=${v.slug}`}
                  className={`rounded-[32px] border border-ink px-5 py-2 text-[13px] transition-colors hover:bg-ink hover:text-paper ${
                    v.slug === view.slug ? "bg-ink text-paper" : ""
                  }`}
                >
                  {t(dict, `panel.sellView.${v.key}`, {}, locale)}
                </Link>
              ))}
            </div>
          ) : null}

          <Card>
            {current.module === "manage" ? (
              <Link href={`/${locale}/panel/spravovat/novy`} className="inline-block text-[13px] underline hover:text-accent">
                {t(dict, "panel.intake.newCase", {}, locale)}
              </Link>
            ) : null}
            {current.module !== "manage" ? (
              <Link href={`/${locale}/panel/${current.slug}/nabidky`} className="inline-block text-[13px] underline hover:text-accent">
                {t(dict, "panel.offers.title", {}, locale)}
              </Link>
            ) : null}
            {view?.slug === "kupuji" ? (
              <Link href={`/${locale}/panel/prodat/kupuji`} className="ml-4 inline-block text-[13px] underline hover:text-accent">
                {t(dict, "panel.buy.title", {}, locale)}
              </Link>
            ) : null}
            {view?.slug === "nabizim" ? (
              <Link href={`/${locale}/panel/prodat/nabizim`} className="ml-4 inline-block text-[13px] underline hover:text-accent">
                {t(dict, "panel.ownOffers.title", {}, locale)}
              </Link>
            ) : null}
          </Card>

          <section>
            <div className="flex items-center justify-between border-b border-ink pb-2 font-mono text-[11px] uppercase tracking-[0.14em]">
              <span>{t(dict, "panel.cases.title", {}, locale)}</span>
              <span aria-hidden>({cases.length})</span>
            </div>
            {cases.length === 0 ? (
              <p className="py-3 text-sm text-ink/70">{t(dict, `panel.sections.${current.module}.workEmpty`, {}, locale)}</p>
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <thead>
                    <tr>
                      <th>{t(dict, "case.reference", {}, locale)}</th>
                      <th>{t(dict, "case.debtor", {}, locale)}</th>
                      <th>{t(dict, "case.amount", {}, locale)}</th>
                      <th>{t(dict, "case.createdAt", {}, locale)}</th>
                      <th>{t(dict, "panel.work.stage", {}, locale)}</th>
                      <th>{t(dict, "panel.work.nextStep", {}, locale)}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {cases.map((c) => (
                      <tr key={c.id} data-case-id={c.id}>
                        <td className="font-mono">
                          <Link href={`/${locale}/panel/pripady/${c.id}`} className="hover:text-accent">
                            {c.reference}
                          </Link>
                        </td>
                        <td>{c.debtorName}</td>
                        <td className="font-mono">{fmtMoney(c.amount, c.currency, locale)}</td>
                        <td className="font-mono">{fmtDate(c.createdAt, locale)}</td>
                        <td>{t(dict, c.stage, {}, locale)}</td>
                        <td>
                          {c.next ? (
                            <Link data-next href={`/${locale}/panel/pripady/${c.id}`} className="underline hover:text-accent">
                              {t(dict, c.next, {}, locale)}
                            </Link>
                          ) : (
                            "—"
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </Table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
