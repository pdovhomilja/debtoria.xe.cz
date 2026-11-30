"use server";

import { redirect } from "next/navigation";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { guard } from "@/lib/services/guard";
import { sendFree, sendStructured } from "@/lib/services/channels";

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
