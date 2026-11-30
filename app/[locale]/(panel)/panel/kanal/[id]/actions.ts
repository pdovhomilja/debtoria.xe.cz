"use server";

import { redirect } from "next/navigation";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { guard } from "@/lib/services/guard";
import { sendFree, sendStructured } from "@/lib/services/channels";
import { acceptAssessment, grantAssessment, revokeAssessment } from "@/lib/services/access-grants";

function back(formData: FormData, code?: string): string {
  const locale = String(formData.get("locale") ?? "cs");
  const id = encodeURIComponent(String(formData.get("channelId") ?? ""));
  return `/${locale}/panel/kanal/${id}${code ? `?refused=${code}` : ""}`;
}

// A structured message (A12): the kind and its fixed fields only, never typed text.
export async function sendStructuredAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const channelId = String(formData.get("channelId") ?? "");
  const allowed = await guard(user.id, "channel.message", { kind: "channel", channelId, orgId: org.id });
  if (!allowed.ok) redirect(back(formData, allowed.code));

  const type = String(formData.get("type") ?? "");
  const num = (k: string) => (formData.get(k) ? Number(formData.get(k)) : undefined);
  const values =
    type === "PROPOSE_TERMS"
      ? { price: num("price"), commissionPct: num("commissionPct"), currency: String(formData.get("currency") ?? "CZK") }
      : type === "QUESTION"
        ? { question: String(formData.get("question") ?? "") }
        : undefined;
  const clean = values && Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined));
  const result = await sendStructured(user.id, org.id, channelId, { type, ...(clean && { values: clean }) }, env.APP_ENV);
  redirect(back(formData, result.ok ? undefined : result.code));
}

// Free text and/or a redacted file after U1: waits for support before the other side sees it.
export async function sendFreeAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const channelId = String(formData.get("channelId") ?? "");
  const allowed = await guard(user.id, "channel.message", { kind: "channel", channelId, orgId: org.id });
  if (!allowed.ok) redirect(back(formData, allowed.code));

  const attachment = String(formData.get("attachmentDocVersionId") ?? "");
  const result = await sendFree(
    user.id,
    org.id,
    channelId,
    { body: String(formData.get("body") ?? ""), ...(attachment && { attachmentDocVersionId: attachment }) },
    env.APP_ENV,
  );
  redirect(back(formData, result.ok ? "SENT_FOR_MODERATION" : result.code));
}

// U1 (A13): the owner's acting person grants a scope for a number of days (≤ Config.d3.u1MaxDays).
export async function grantAssessmentAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const channelId = String(formData.get("channelId") ?? "");
  const allowed = await guard(user.id, "assessment.grant", { kind: "channel", channelId, orgId: org.id });
  if (!allowed.ok) redirect(back(formData, allowed.code));

  const days = Number(formData.get("days"));
  const result = await grantAssessment(
    user.id,
    org.id,
    channelId,
    {
      purpose: String(formData.get("purpose") ?? ""),
      docVersionIds: formData.getAll("docVersionIds").map(String),
      debtorFields: formData.getAll("debtorFields").map(String),
      validUntil: new Date(Date.now() + (Number.isFinite(days) ? days : 0) * 86_400_000),
    },
    env.APP_ENV,
  );
  redirect(back(formData, result.ok ? undefined : result.code));
}

// The grantee's acting person accepts the terms version shown on the page.
export async function acceptAssessmentAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const allowed = await guard(user.id, "assessment.accept", { kind: "org", orgId: org.id });
  if (!allowed.ok) redirect(back(formData, allowed.code));

  const result = await acceptAssessment(user.id, org.id, String(formData.get("grantId") ?? ""), String(formData.get("termsVersion") ?? ""), env.APP_ENV);
  redirect(back(formData, result.ok ? undefined : result.code));
}

// Immediate: the grantee's next read is refused.
export async function revokeAssessmentAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const channelId = String(formData.get("channelId") ?? "");
  const allowed = await guard(user.id, "assessment.grant", { kind: "channel", channelId, orgId: org.id });
  if (!allowed.ok) redirect(back(formData, allowed.code));

  const result = await revokeAssessment(user.id, org.id, String(formData.get("grantId") ?? ""), String(formData.get("reason") ?? ""), env.APP_ENV);
  redirect(back(formData, result.ok ? undefined : result.code));
}
