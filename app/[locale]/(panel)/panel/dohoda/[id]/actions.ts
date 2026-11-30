"use server";

import { redirect } from "next/navigation";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { billingProvider } from "@/lib/providers";
import { guard } from "@/lib/services/guard";
import { approveDeal, proposeTerms, rejectDeal, withdrawDeal } from "@/lib/services/deals";
import { confirmPurchasePrice, runHandover, uploadCompletionEvidence } from "@/lib/services/handover";
import { requestCancellation } from "@/lib/services/corrections";
import { collectInput } from "../../_offers/collect-terms";

const str = (formData: FormData, k: string) => String(formData.get(k) ?? "");

// Either side's owner proposes the terms (A15): price or the COLLECT terms (C02), package and documents. Every
// change is a new version; the deal page then shows it for approval.
export async function proposeTermsAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const locale = str(formData, "locale") || "cs";
  const channelId = str(formData, "channelId");
  const allowed = await guard(user.id, "deal.propose", { kind: "channel", channelId, orgId: org.id });
  if (!allowed.ok) redirect(`/${locale}/panel/kanal/${encodeURIComponent(channelId)}?refused=${allowed.code}`);

  const input = {
    ...(str(formData, "price") && { price: str(formData, "price") }),
    ...collectInput(formData),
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
  // Agreed: the handover (U3) starts right away; a failing step shows on the screen with "Zopakovat" (A18).
  if (result.ok && result.status === "AGREED") await runHandover(user.id, org.id, str(formData, "dealId"), env.APP_ENV, billingProvider());
  redirect(`/${locale}/panel/dohoda/${dealId}${result.ok ? "" : `?refused=${result.code}`}`);
}

// Reject (either side) or withdraw (the proposer) before agreement (A17): the deal closes, the page shows "Nabídka zanikla".
export async function endDealAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const locale = str(formData, "locale") || "cs";
  const dealId = str(formData, "dealId");
  const allowed = await guard(user.id, "deal.propose", { kind: "channel", channelId: str(formData, "channelId"), orgId: org.id });
  if (!allowed.ok) redirect(`/${locale}/panel/dohoda/${encodeURIComponent(dealId)}?refused=${allowed.code}`);
  const end = str(formData, "to") === "WITHDRAWN" ? withdrawDeal : rejectDeal;
  const result = await end(user.id, org.id, dealId, env.APP_ENV);
  redirect(`/${locale}/panel/dohoda/${encodeURIComponent(dealId)}${result.ok ? "" : `?refused=${result.code}`}`);
}

// Starts again from the failed (or waiting) handover step under the same IDs (A18, "Zopakovat").
export async function runHandoverAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const locale = str(formData, "locale") || "cs";
  const dealId = str(formData, "dealId");
  const allowed = await guard(user.id, "deal.propose", { kind: "channel", channelId: str(formData, "channelId"), orgId: org.id });
  if (!allowed.ok) redirect(`/${locale}/panel/dohoda/${encodeURIComponent(dealId)}?refused=${allowed.code}`);
  const result = await runHandover(user.id, org.id, dealId, env.APP_ENV, billingProvider());
  redirect(`/${locale}/panel/dohoda/${encodeURIComponent(dealId)}${result.ok ? "" : `?refused=${result.code}`}`);
}

// SELL (D03): this side confirms the recorded purchase price; the handover then continues.
export async function confirmPurchasePriceAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const locale = str(formData, "locale") || "cs";
  const dealId = str(formData, "dealId");
  const allowed = await guard(user.id, "deal.approve", { kind: "channel", channelId: str(formData, "channelId"), orgId: org.id });
  if (!allowed.ok) redirect(`/${locale}/panel/dohoda/${encodeURIComponent(dealId)}?refused=${allowed.code}`);
  const result = await confirmPurchasePrice(user.id, org.id, dealId, env.APP_ENV, billingProvider());
  redirect(`/${locale}/panel/dohoda/${encodeURIComponent(dealId)}${result.ok ? "" : `?refused=${result.code}`}`);
}

// SELL (D03): the completion evidence (e.g. the bank statement of the paid price) for support to verify.
export async function uploadCompletionEvidenceAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const locale = str(formData, "locale") || "cs";
  const dealId = str(formData, "dealId");
  const allowed = await guard(user.id, "deal.propose", { kind: "channel", channelId: str(formData, "channelId"), orgId: org.id });
  if (!allowed.ok) redirect(`/${locale}/panel/dohoda/${encodeURIComponent(dealId)}?refused=${allowed.code}`);
  const file = formData.get("file");
  const bytes = file instanceof File ? Buffer.from(await file.arrayBuffer()) : Buffer.alloc(0);
  const result = await uploadCompletionEvidence(user.id, org.id, dealId, { type: file instanceof File ? file.type : "", bytes }, env.APP_ENV);
  redirect(`/${locale}/panel/dohoda/${encodeURIComponent(dealId)}${result.ok ? "?evidence=UPLOADED" : `?refused=${result.code}`}`);
}

// After agreement either side's owner asks support to cancel the deal, with a reason (A19, Config.d7).
export async function requestCancellationAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const locale = str(formData, "locale") || "cs";
  const dealId = str(formData, "dealId");
  const allowed = await guard(user.id, "deal.propose", { kind: "channel", channelId: str(formData, "channelId"), orgId: org.id });
  if (!allowed.ok) redirect(`/${locale}/panel/dohoda/${encodeURIComponent(dealId)}?refused=${allowed.code}`);
  const result = await requestCancellation(user.id, org.id, dealId, str(formData, "reason"), env.APP_ENV);
  redirect(`/${locale}/panel/dohoda/${encodeURIComponent(dealId)}${result.ok ? "?cancel=REQUESTED" : `?refused=${result.code}`}`);
}
