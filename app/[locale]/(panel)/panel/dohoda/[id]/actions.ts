"use server";

import { redirect } from "next/navigation";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { guard } from "@/lib/services/guard";
import { approveDeal, proposeTerms } from "@/lib/services/deals";

const str = (formData: FormData, k: string) => String(formData.get(k) ?? "");

// Either side's owner proposes the terms (A15): price or commission, package and documents. Every
// change is a new version; the deal page then shows it for approval.
export async function proposeTermsAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const locale = str(formData, "locale") || "cs";
  const channelId = str(formData, "channelId");
  const allowed = await guard(user.id, "deal.propose", { kind: "channel", channelId, orgId: org.id });
  if (!allowed.ok) redirect(`/${locale}/panel/kanal/${encodeURIComponent(channelId)}?refused=${allowed.code}`);

  const input = {
    ...(str(formData, "price") && { price: str(formData, "price") }),
    ...(str(formData, "commissionPct") && { commissionPct: str(formData, "commissionPct") }),
    currency: str(formData, "currency") || "CZK",
    packageDocVersionIds: formData.getAll("packageDocVersionIds").map(String),
    documentVersionIds: formData.getAll("documentVersionIds").map(String),
  };
  const result = await proposeTerms(user.id, org.id, channelId, input, env.APP_ENV);
  if (!result.ok) {
    const dealId = str(formData, "dealId");
    redirect(dealId ? `/${locale}/panel/dohoda/${encodeURIComponent(dealId)}?refused=${result.code}` : `/${locale}/panel/kanal/${encodeURIComponent(channelId)}?refused=${result.code}`);
  }
  redirect(`/${locale}/panel/dohoda/${encodeURIComponent(result.dealId)}`);
}

// This side's approval of the exact version shown on the screen. A changed version → STALE_VERSION.
// The second side's approval agrees the deal (A16); the form's key makes a resend a replay.
export async function approveDealAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const locale = str(formData, "locale") || "cs";
  const dealId = encodeURIComponent(str(formData, "dealId"));
  const allowed = await guard(user.id, "deal.approve", { kind: "channel", channelId: str(formData, "channelId"), orgId: org.id });
  if (!allowed.ok) redirect(`/${locale}/panel/dohoda/${dealId}?refused=${allowed.code}`);

  const result = await approveDeal(user.id, org.id, str(formData, "dealVersionId"), env.APP_ENV, str(formData, "idempotencyKey") || undefined);
  redirect(`/${locale}/panel/dohoda/${dealId}${result.ok ? "" : `?refused=${result.code}`}`);
}
