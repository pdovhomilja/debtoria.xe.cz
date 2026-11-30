"use server";

import { redirect } from "next/navigation";
import { EvidenceLevel } from "@prisma/client";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { guard } from "@/lib/services/guard";
import { orderListingAd, publishOffer } from "@/lib/services/offers";

// "Prodat" on the case card (D01): publishes the case's SELL offer with the owner's evidence label and opens it in Nabízím.
export async function sellAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const caseId = String(formData.get("caseId") ?? "");
  const back = (code: string) => redirect(`/${locale}/panel/pripady/${encodeURIComponent(caseId)}?sellRefused=${code}`);

  const allowed = await guard(user.id, "offer.publishSell", { kind: "case", caseId });
  if (!allowed.ok) back(allowed.code);
  const label = String(formData.get("evidenceLevel") ?? "");
  if (!Object.values<string>(EvidenceLevel).includes(label)) back("EVIDENCE_LEVEL");
  const result = await publishOffer(user.id, caseId, "SELL", env.APP_ENV, { evidenceLevel: label as EvidenceLevel });
  if (!result.ok) back(result.code);
  else redirect(`/${locale}/panel/prodat/nabizim/${result.offerId}`);
}

// "Zvýraznit" (D01): orders the paid listing ad at the price the page showed. The idempotency key comes
// from the rendered form, so a double click orders once; the service allows one ad per offer anyway.
export async function highlightAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const offerId = String(formData.get("offerId") ?? "");
  const back = `/${String(formData.get("locale") ?? "cs")}/panel/prodat/nabizim/${encodeURIComponent(offerId)}`;
  const allowed = await guard(user.id, "order.place", { kind: "org", orgId: org.id });
  if (!allowed.ok) redirect(`${back}?result=${allowed.code}`);
  const result = await orderListingAd(user.id, offerId, String(formData.get("idempotencyKey") ?? ""), env.APP_ENV);
  redirect(`${back}?result=${result.ok ? "ORDERED" : result.code}`);
}
