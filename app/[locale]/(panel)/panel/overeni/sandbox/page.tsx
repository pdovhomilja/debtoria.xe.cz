import Link from "next/link";
import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { fakeBankId, SANDBOX_SCENARIOS } from "@/lib/providers/fakes/identity";
import { Badge, Card } from "@/components/ui";

// The sandbox Bank iD login page (fake OIDC issuer). Each scenario links to the app's callback with
// the answer the issuer would send. Does not exist outside sandbox.
export default async function SandboxBankIdPage({ params, searchParams }: PageProps<"/[locale]/panel/overeni/sandbox">) {
  const { locale } = await params;
  if (!isLocale(locale) || env.APP_ENV !== "sandbox") notFound();
  const { user } = await requireCreditorOrg();
  const dict = await getDictionary(locale);
  const { state, nonce } = await searchParams;
  if (typeof state !== "string" || typeof nonce !== "string") notFound();

  return (
    <div className="flex max-w-2xl flex-col gap-8">
      <Badge tone="warning">{t(dict, "panel.identity.sandbox", {}, locale)}</Badge>
      <h1 className="font-display text-[clamp(32px,4vw,56px)] font-medium leading-[0.9] tracking-[-0.03em]">
        {t(dict, "panel.identity.sandboxTitle", {}, locale)}
      </h1>
      <Card>
        <ul className="flex flex-col gap-3">
          {SANDBOX_SCENARIOS.map((scenario) => {
            const answer = fakeBankId.authorize({ state, nonce, scenario, subject: `sandbox-${user.id}` });
            const q = new URLSearchParams(answer as Record<string, string>);
            return (
              <li key={scenario}>
                <Link href={`/api/identity/callback?${q}`} prefetch={false} className="text-sm underline hover:text-accent">
                  {t(dict, `panel.identity.scenario.${scenario}`, {}, locale)}
                </Link>
              </li>
            );
          })}
        </ul>
      </Card>
    </div>
  );
}
