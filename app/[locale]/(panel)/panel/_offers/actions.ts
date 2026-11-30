"use server";

import { redirect } from "next/navigation";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { guard } from "@/lib/services/guard";
import { expressInterest } from "@/lib/services/offers";

// "Mám zájem" (A11): opens the firm's channel for this offer and goes there (A12). Free, binds nothing.
export async function expressInterestAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const slug = formData.get("slug") === "vymahat" ? "vymahat" : "prodat";
  const offerId = String(formData.get("offerId") ?? "");
  const back = `/${locale}/panel/${slug}/nabidky/${encodeURIComponent(offerId)}`;

  const allowed = await guard(user.id, "offer.interest", { kind: "org", orgId: org.id });
  if (!allowed.ok) redirect(`${back}?refused=${allowed.code}`);
  const result = await expressInterest(user.id, org.id, offerId, env.APP_ENV);
  redirect(result.ok ? `/${locale}/panel/kanal/${result.channelId}` : `${back}?refused=${result.code}`);
}
