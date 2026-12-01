import { cache, type ReactNode } from "react";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale, type Locale } from "@/lib/i18n/locales";
import { t, type Dict } from "@/lib/i18n/t";
import { fmtMoney } from "@/lib/i18n/format";
import { requireCreditorOrg } from "@/lib/authz";
import { loadCaseCard } from "@/lib/services/case-read";
import { readArchive } from "@/lib/services/cases";
import type { CaseCard } from "@/lib/domain/case-card";
import { Badge, Card } from "@/components/ui";

export const TABS = [
  { key: "overview", slug: "" },
  { key: "items", slug: "polozky" },
  { key: "documents", slug: "dokumenty" },
  { key: "payments", slug: "platby" },
  { key: "history", slug: "historie" },
  { key: "attorney", slug: "advokat" },
] as const;

export type TabKey = (typeof TABS)[number]["key"];

// One guarded load per request, shared by the shell and the tab. A refused card is a 404, so a probe
// cannot tell another firm's case from a missing one. Only the firm that sold the case (it holds the
// archive right) is sent to its read-only archive instead (U07).
const getCard = cache(async (locale: Locale, caseId: string): Promise<CaseCard> => {
  const { user } = await requireCreditorOrg();
  const result = await loadCaseCard(user.id, caseId);
  if (result.ok) return result.value;
  if (result.code === "FORBIDDEN" && (await readArchive(user.id, caseId)).ok) redirect(`/${locale}/panel/pripady/${caseId}/archiv`);
  notFound();
});

export async function openCard(
  params: Promise<{ locale: string; id: string }>,
): Promise<{ locale: Locale; dict: Dict; card: CaseCard }> {
  const { locale, id } = await params;
  if (!isLocale(locale)) notFound();
  const [dict, card] = await Promise.all([getDictionary(locale), getCard(locale, id)]);
  return { locale, dict, card };
}

export function CardShell({
  locale,
  dict,
  card,
  tab,
  children,
}: {
  locale: Locale;
  dict: Dict;
  card: CaseCard;
  tab: TabKey;
  children: ReactNode;
}) {
  const o = card.overview;
  const base = `/${locale}/panel/pripady/${o.id}`;
  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-3">
        <h1 className="font-mono text-[clamp(28px,3.5vw,48px)] tracking-[-0.01em]">
          {o.reference}
          <span className="ml-4 font-sans text-[clamp(16px,1.6vw,22px)]">{o.debtorName}</span>
        </h1>
        <div className="flex items-baseline gap-6">
          <Badge>{t(dict, `panel.card.manageStage.${o.manageStage}`, {}, locale)}</Badge>
          <span className="font-mono text-[clamp(18px,2vw,27px)]">{fmtMoney(o.amount, o.currency, locale)}</span>
        </div>
      </div>

      {o.origin === "LEGACY" ? (
        <Card className="border-signal-yellow">
          <p className="text-sm text-ink/70">{t(dict, "panel.card.legacyNote", {}, locale)}</p>
        </Card>
      ) : null}

      <div className="flex flex-wrap gap-3" role="tablist">
        {TABS.map((x) => (
          <Link
            key={x.key}
            role="tab"
            aria-selected={x.key === tab}
            href={x.slug ? `${base}/${x.slug}` : base}
            className={`rounded-[32px] border border-ink px-5 py-2 text-[13px] transition-colors hover:bg-ink hover:text-paper ${
              x.key === tab ? "bg-ink text-paper" : ""
            }`}
          >
            {t(dict, `panel.card.tabs.${x.key}`, {}, locale)}
          </Link>
        ))}
      </div>

      <section role="tabpanel">{children}</section>
    </div>
  );
}
