import Link from "next/link";
import { notFound } from "next/navigation";
import { getDictionary } from "@/lib/i18n/dictionaries";
import { isLocale } from "@/lib/i18n/locales";
import { t } from "@/lib/i18n/t";
import { readInvite } from "@/lib/services/users";
import { InviteAcceptForm } from "./invite-accept-form";

// U11: the invitee's page. A used, expired or unknown link shows a sentence, never the form.
export default async function InvitePage({ params }: PageProps<"/[locale]/pozvanka/[token]">) {
  const { locale, token } = await params;
  if (!isLocale(locale)) notFound();
  const dict = await getDictionary(locale);
  const invite = await readInvite(token);

  return (
    <div className="flex flex-1 flex-col bg-paper text-ink">
      <header className="flex items-stretch border-b border-rule">
        <Link href={`/${locale}`} className="flex items-center px-5 py-4 font-display text-lg font-medium tracking-[-0.01em]">
          {t(dict, "common.appName", {}, locale)}
        </Link>
      </header>
      <div className="flex flex-1 flex-col gap-8 px-6 py-16 lg:px-14">
        <h1 className="font-display text-[clamp(40px,6vw,80px)] font-medium leading-[0.85] tracking-[-0.03em]">{t(dict, "invite.title", {}, locale)}.</h1>
        {invite.ok ? (
          <>
            <p className="max-w-xl text-sm text-ink/70">
              {t(dict, "invite.intro", { email: invite.email, role: t(dict, `admin.audit.roles.${invite.role}`, {}, locale) }, locale)}
            </p>
            <InviteAcceptForm dict={dict} locale={locale} token={token} needsFirm={invite.needsFirm} attorney={invite.role === "ATTORNEY"} />
          </>
        ) : (
          <p className="max-w-xl text-signal" data-refused={invite.code}>
            {t(dict, `invite.result.${invite.code}`, {}, locale)}
          </p>
        )}
      </div>
    </div>
  );
}
