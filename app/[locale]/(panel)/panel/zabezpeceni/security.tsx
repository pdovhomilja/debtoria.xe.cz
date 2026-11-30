import QRCode from "qrcode";
import type { Dict } from "@/lib/i18n/t";
import { t } from "@/lib/i18n/t";
import { mfaStatus } from "@/lib/auth/mfa";
import { startMfaAction } from "@/lib/auth/actions";
import { Badge, Card } from "@/components/ui";
import { ConfirmForm } from "./confirm-form";

// E03 Zabezpečení: the person's second factor. Shared by the panel, agency and admin pages (support
// needs MFA for every support action). `back` = this page's own URL.
export async function Security({ userId, dict, locale, back }: { userId: string; dict: Dict; locale: string; back: string }) {
  const status = await mfaStatus(userId);
  const qr = !status.enabled && status.pending ? await QRCode.toString(status.pending.uri, { type: "svg", margin: 1 }) : null;
  return (
    <div className="flex max-w-2xl flex-col gap-8">
      <h1 className="font-display text-[clamp(40px,5vw,72px)] font-medium leading-[0.85] tracking-[-0.03em]">
        {t(dict, "mfa.title", {}, locale)}.
      </h1>
      <p className="text-sm text-ink/70">{t(dict, "mfa.intro", {}, locale)}</p>
      <Card>
        <div className="flex flex-col gap-2">
          <Badge tone={status.enabled ? "success" : "warning"}>{t(dict, status.enabled ? "mfa.on" : "mfa.off", {}, locale)}</Badge>
          {status.enabled ? <p className="text-sm text-ink/70">{t(dict, "mfa.recoveryLeft", { count: status.recoveryLeft }, locale)}</p> : null}
        </div>
      </Card>
      {!status.enabled && !status.pending ? (
        <form action={startMfaAction}>
          <input type="hidden" name="locale" value={locale} />
          <input type="hidden" name="back" value={back} />
          <button type="submit" className="rounded-[32px] bg-accent px-6 py-3 text-sm font-medium text-white hover:bg-accent-hover">
            {t(dict, "mfa.start", {}, locale)}
          </button>
        </form>
      ) : null}
      {!status.enabled && status.pending && qr ? (
        <Card>
          <div className="flex flex-col gap-4">
            <p className="text-sm">{t(dict, "mfa.scan", {}, locale)}</p>
            <div className="w-48" data-testid="mfa-qr" dangerouslySetInnerHTML={{ __html: qr }} />
            <p className="text-sm text-ink/70">
              {t(dict, "mfa.manual", {}, locale)} <code className="font-mono break-all" data-testid="mfa-secret">{status.pending.secret}</code>
            </p>
            <ConfirmForm dict={dict} locale={locale} />
          </div>
        </Card>
      ) : null}
    </div>
  );
}
