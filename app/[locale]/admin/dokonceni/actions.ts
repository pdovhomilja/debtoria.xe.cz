"use server";

import { redirect } from "next/navigation";
import { requireRole } from "@/lib/authz";
import { env } from "@/lib/env";
import { billingProvider } from "@/lib/providers";
import { verifyCompletion } from "@/lib/services/handover";

// Support verifies one completion evidence on /admin/dokonceni (D03); the service re-checks the
// support role and continues the handover to the change of owner.
export async function verifyCompletionAction(formData: FormData): Promise<void> {
  const { user } = await requireRole("ADMIN", "SUPPORT");
  const locale = String(formData.get("locale") ?? "cs");
  const result = await verifyCompletion(user.id, String(formData.get("dealId") ?? ""), String(formData.get("versionId") ?? ""), env.APP_ENV, billingProvider());
  const code = !result.ok ? result.code : result.status === "DONE" ? null : (result.lastError ?? result.status);
  redirect(`/${locale}/admin/dokonceni${code ? `?refused=${encodeURIComponent(code)}` : "?done=1"}`);
}
