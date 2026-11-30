"use server";

import { redirect } from "next/navigation";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { guard } from "@/lib/services/guard";
import { publishOffer } from "@/lib/services/offers";

// "Hledat agenturu" on the case card (C01): publishes the case's COLLECT offer (U0) and opens it.
// The ticked instruction is the owner's recorded instruction under D4 (handover before the minimum stage).
export async function searchAgencyAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const caseId = String(formData.get("caseId") ?? "");
  const back = (code: string) => redirect(`/${locale}/panel/pripady/${encodeURIComponent(caseId)}?refused=${code}`);

  const allowed = await guard(user.id, "offer.publishCollect", { kind: "case", caseId });
  if (!allowed.ok) back(allowed.code);
  const result = await publishOffer(user.id, caseId, "COLLECT", env.APP_ENV, { clientInstruction: formData.get("clientInstruction") === "on" });
  if (!result.ok) back(result.code);
  else redirect(`/${locale}/panel/vymahat/nabidky/${result.offerId}`);
}
