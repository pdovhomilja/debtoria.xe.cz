"use server";

import { redirect } from "next/navigation";
import { requireRole } from "@/lib/authz";
import { setProdat } from "@/lib/services/readiness";

// O16 on /admin/pripravenost: an admin switches PRODAT in production on or off, always with a reason.
export async function setProdatAction(formData: FormData): Promise<void> {
  const { user } = await requireRole("ADMIN");
  const locale = String(formData.get("locale") ?? "cs");
  const result = await setProdat(user.id, formData.get("enabled") === "true", String(formData.get("reason") ?? ""), "production");
  redirect(`/${locale}/admin/pripravenost${result.ok ? "" : `?refused=${result.code}`}`);
}
