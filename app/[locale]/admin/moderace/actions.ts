"use server";

import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/authz";
import { env } from "@/lib/env";
import { moderateMessage } from "@/lib/services/channels";

// Support's decision on one pending channel message (A12); the service re-checks the support role.
export async function moderateMessageAction(formData: FormData): Promise<void> {
  const { user } = await requireRole("ADMIN", "SUPPORT");
  const decision = String(formData.get("decision") ?? "");
  if (decision === "APPROVED" || decision === "REJECTED") await moderateMessage(user.id, String(formData.get("id") ?? ""), decision, env.APP_ENV);
  revalidatePath(`/${String(formData.get("locale") ?? "cs")}/admin/moderace`);
}
