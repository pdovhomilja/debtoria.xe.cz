"use server";

import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/authz";
import { env } from "@/lib/env";
import { verifyAttorney } from "@/lib/services/legal-orders";

// Support's decision on /admin/advokati after checking the ČAK number by hand; the service re-checks the role.
export async function decideAttorneyAction(formData: FormData): Promise<void> {
  const { user } = await requireRole("ADMIN", "SUPPORT");
  const decision = String(formData.get("decision") ?? "");
  if (decision === "VERIFIED" || decision === "REJECTED") await verifyAttorney(user.id, String(formData.get("id") ?? ""), decision, env.APP_ENV);
  revalidatePath(`/${String(formData.get("locale") ?? "cs")}/admin/advokati`);
}
