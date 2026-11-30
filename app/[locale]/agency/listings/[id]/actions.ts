"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireAgency } from "@/lib/authz";
import { env } from "@/lib/env";
import { guard } from "@/lib/services/guard";
import { placeBid } from "@/lib/services/marketplace";
import { expressInterest } from "@/lib/services/offers";
import { proposeTerms } from "@/lib/services/deals";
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
