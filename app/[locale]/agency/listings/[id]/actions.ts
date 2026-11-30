"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireAgency } from "@/lib/authz";
import { env } from "@/lib/env";
import { guard } from "@/lib/services/guard";
import { placeBid } from "@/lib/services/marketplace";
import { expressInterest } from "@/lib/services/offers";
import { approveDeal, proposeTerms } from "@/lib/services/deals";
import { runHandover } from "@/lib/services/handover";
import { billingProvider } from "@/lib/providers";
import { collectInput } from "@/app/[locale]/(panel)/panel/_offers/collect-terms";

export async function placeBidAction(formData: FormData): Promise<void> {
  const { agency } = await requireAgency();
  const listingId = String(formData.get("listingId") ?? "");
  const locale = String(formData.get("locale") ?? "en");
  const successFeePct = String(formData.get("successFeePct") ?? "");
  const fixedFees = formData.get("fixedFees");
  const scope = String(formData.get("scope") ?? "amicable");
  const estimatedDaysRaw = formData.get("estimatedDays");
  const notesRaw = formData.get("notes");

  await placeBid({
    listingId,
    agencyId: agency.id,
    successFeePct,
    fixedFees: typeof fixedFees === "string" && fixedFees ? fixedFees : undefined,
    scope: scope as "amicable" | "amicable_plus_legal",
    estimatedDays:
      typeof estimatedDaysRaw === "string" && estimatedDaysRaw ? Number(estimatedDaysRaw) : undefined,
    notes: typeof notesRaw === "string" && notesRaw ? notesRaw : undefined,
  });

  revalidatePath(`/${locale}/agency/listings/${listingId}`);
}

// The agency proposes (or changes) its terms on a COLLECT offer (C02): opens its channel if needed
// ("Mám zájem") and writes the proposal as the channel's deal version. Free, binds nothing.
export async function proposeOnOfferAction(formData: FormData): Promise<void> {
  const { user, agency } = await requireAgency();
  const locale = String(formData.get("locale") ?? "cs");
  const offerId = String(formData.get("offerId") ?? "");
  const back = `/${locale}/agency/listings/${encodeURIComponent(offerId)}`;

  const allowed = await guard(user.id, "offer.interest", { kind: "org", orgId: agency.organizationId });
  if (!allowed.ok) redirect(`${back}?refused=${allowed.code}`);
  const ch = await expressInterest(user.id, agency.organizationId, offerId, env.APP_ENV);
  if (!ch.ok) redirect(`${back}?refused=${ch.code}`);
  const result = await proposeTerms(user.id, agency.organizationId, ch.channelId, collectInput(formData), env.APP_ENV);
  redirect(result.ok ? back : `${back}?refused=${result.code}`);
}

// The agency approves (or, second, confirms) the exact version shown (C03). The confirmation that
// agrees the deal starts the handover right away, as on the owner's deal screen (A18).
export async function approveOnOfferAction(formData: FormData): Promise<void> {
  const { user, agency } = await requireAgency();
  const str = (k: string) => String(formData.get(k) ?? "");
  const locale = str("locale") || "cs";
  const back = `/${locale}/agency/listings/${encodeURIComponent(str("offerId"))}`;
  const allowed = await guard(user.id, "deal.approve", { kind: "channel", channelId: str("channelId"), orgId: agency.organizationId });
  if (!allowed.ok) redirect(`${back}?refused=${allowed.code}`);
  const result = await approveDeal(user.id, agency.organizationId, str("dealVersionId"), env.APP_ENV, str("idempotencyKey") || undefined);
  if (result.ok && result.status === "AGREED") await runHandover(user.id, agency.organizationId, str("dealId"), env.APP_ENV, billingProvider());
  redirect(result.ok ? back : `${back}?refused=${result.code}`);
}
