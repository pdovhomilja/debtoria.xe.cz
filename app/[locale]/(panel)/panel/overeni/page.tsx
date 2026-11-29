import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { fmtDate } from "@/lib/i18n/format";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { identityStatus } from "@/lib/services/identity";
import { Badge, Card } from "@/components/ui";

const TONE = { VERIFIED: "success", IN_PROGRESS: "warning", REJECTED: "danger", SUSPENDED: "danger", NOT_VERIFIED: "default" } as const;
const KNOWN_RESULTS = ["VERIFIED", "REJECTED", "OUTAGE", "PROVIDER_UNAVAILABLE", "ALREADY_VERIFIED"];

// The person's Bank iD status (spec §6). Selling, binding offers, orders and approvals need VERIFIED.
export default async function IdentityPage({ params, searchParams }: PageProps<"/[locale]/panel/overeni">) {
  const { locale } = await params;
  if (!isLocale(locale)) notFound();
  const { user } = await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const identity = await identityStatus(user.id);
  const result = (await searchParams).result;
  const resultKey = typeof result === "string" ? (KNOWN_RESULTS.includes(result) ? result : "REFUSED") : null;

  return (
    <div className="flex max-w-2xl flex-col gap-8">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">
        {t(dict, "panel.identity.title", {}, locale)}.
      </h1>
      <p className="text-sm text-ink/70">{t(dict, "panel.identity.intro", {}, locale)}</p>

      {resultKey ? (
        <Card className={resultKey === "VERIFIED" ? "border-signal-green" : "border-signal"}>
          <p className="text-sm" role="status">
            {t(dict, `panel.identity.result.${resultKey}`, {}, locale)}
          </p>
        </Card>
      ) : null}

      <Card>
        <div className="flex flex-col gap-2">
          <Badge tone={TONE[identity.status]}>{t(dict, `panel.identity.status.${identity.status}`, {}, locale)}</Badge>
          {identity.status === "VERIFIED" && identity.verifiedAt ? (
            <p className="text-sm text-ink/70">
              {t(dict, "panel.identity.verifiedAt", { date: fmtDate(identity.verifiedAt, locale) }, locale)}
              {identity.environment === "sandbox" ? ` · ${t(dict, "panel.identity.sandbox", {}, locale)}` : null}
            </p>
          ) : null}
        </div>
      </Card>

      {identity.status !== "VERIFIED" ? (
        <form action="/api/identity/start" method="post">
          <input type="hidden" name="locale" value={locale} />
          <button
            type="submit"
            className="inline-flex items-center gap-3 rounded-[32px] bg-accent px-5 py-2 text-[13px] font-medium text-white transition-colors hover:bg-accent-hover"
          >
            <span>{t(dict, "panel.identity.start", {}, locale)}</span>
            <span aria-hidden>→</span>
          </button>
        </form>
      ) : null}
      {env.APP_ENV === "sandbox" ? <p className="text-xs text-ink/60">{t(dict, "panel.identity.sandboxNote", {}, locale)}</p> : null}
    </div>
  );
}
