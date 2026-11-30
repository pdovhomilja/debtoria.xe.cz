"use server";

import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import { requireRole } from "@/lib/authz";
import { env } from "@/lib/env";
import { decideCancellation } from "@/lib/services/corrections";

// Support's decision on /admin/storna (A19). The form's key makes a resend the same decision; the
// service re-checks the support role. Each fee field is the amount that payer still owes.
export async function decideCancellationAction(formData: FormData): Promise<void> {
  const { user } = await requireRole("ADMIN", "SUPPORT");
  const locale = String(formData.get("locale") ?? "cs");
  const feeAmounts: Record<string, string> = {};
  for (const [k, v] of formData.entries()) if (k.startsWith("fee:")) feeAmounts[k.slice(4)] = String(v).trim().replace(",", ".");
  const result = await decideCancellation(
    user.id,
    String(formData.get("id") ?? ""),
    { decision: formData.get("decision") === "CANCEL" ? "CANCEL" : "REJECT", reason: String(formData.get("reason") ?? ""), feeAmounts },
    String(formData.get("idempotencyKey") ?? "") || randomUUID(),
    env.APP_ENV,
  );
  redirect(`/${locale}/admin/storna${result.ok ? "" : `?refused=${result.code}`}`);
}
