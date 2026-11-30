"use server";

import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/authz";
import { env } from "@/lib/env";
import { reviewRedaction } from "@/lib/services/redaction";

// Support's decision on one redacted copy (A14); the service re-checks the support role.
export async function reviewRedactionAction(formData: FormData): Promise<void> {
  const { user } = await requireRole("ADMIN", "SUPPORT");
  const decision = String(formData.get("decision") ?? "");
  if (decision === "APPROVED" || decision === "REJECTED") await reviewRedaction(user.id, String(formData.get("id") ?? ""), decision, env.APP_ENV);
  revalidatePath(`/${String(formData.get("locale") ?? "cs")}/admin/zacerneni`);
}
