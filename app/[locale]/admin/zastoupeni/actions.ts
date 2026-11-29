"use server";

import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/authz";
import { env } from "@/lib/env";
import { suspendIdentity } from "@/lib/services/identity";
import { revokeRepresentation, verifyRepresentation } from "@/lib/services/representation";

// Support decisions on /admin/zastoupeni. Each needs a reason; the services re-check the support role.
export async function decideRepresentationAction(formData: FormData): Promise<void> {
  const { user } = await requireRole("ADMIN", "SUPPORT");
  const id = String(formData.get("id") ?? "");
  const reason = String(formData.get("reason") ?? "");
  const decision = String(formData.get("decision") ?? "");
  if (decision === "VERIFIED" || decision === "REJECTED") await verifyRepresentation(user.id, id, decision, reason, env.APP_ENV);
  if (decision === "REVOKED") await revokeRepresentation(user.id, id, reason, env.APP_ENV);
  revalidatePath(`/${String(formData.get("locale") ?? "cs")}/admin/zastoupeni`);
}

export async function suspendIdentityAction(formData: FormData): Promise<void> {
  const { user } = await requireRole("ADMIN", "SUPPORT");
  await suspendIdentity(user.id, String(formData.get("userId") ?? ""), String(formData.get("reason") ?? ""), env.APP_ENV);
  revalidatePath(`/${String(formData.get("locale") ?? "cs")}/admin/zastoupeni`);
}
