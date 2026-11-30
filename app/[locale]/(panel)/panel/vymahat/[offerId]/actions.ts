"use server";

import { redirect } from "next/navigation";
import { requireCreditorOrg } from "@/lib/authz";
import { guard } from "@/lib/services/guard";
import { pickProposal } from "@/lib/services/deals";

// "Vybrat" (C02): opens the picked proposal's deal for the owner's approval. Picking writes nothing.
export async function pickProposalAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const offerId = String(formData.get("offerId") ?? "");
  const back = (code: string) => redirect(`/${locale}/panel/vymahat/${encodeURIComponent(offerId)}?refused=${code}`);

  const allowed = await guard(user.id, "deal.read", { kind: "org", orgId: org.id });
  if (!allowed.ok) back(allowed.code);
  const result = await pickProposal(user.id, org.id, String(formData.get("dealId") ?? ""));
  if (!result.ok) back(result.code);
  else redirect(`/${locale}/panel/dohoda/${encodeURIComponent(result.dealId)}`);
}
