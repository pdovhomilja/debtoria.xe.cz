"use server";

import { redirect } from "next/navigation";
import { requireRole } from "@/lib/authz";
import { env } from "@/lib/env";
import { saveRepoRate } from "@/lib/services/interest";

// Support enters a ČNB repo rate on /admin/repo-sazby (B05); the service re-checks the support role.
export async function saveRepoRateAction(formData: FormData): Promise<void> {
  const { user } = await requireRole("ADMIN", "SUPPORT");
  const locale = String(formData.get("locale") ?? "cs");
  const result = await saveRepoRate(
    user.id,
    {
      validFrom: String(formData.get("validFrom") ?? ""),
      ratePct: String(formData.get("ratePct") ?? "").trim().replace(",", "."),
      sourceUrl: String(formData.get("sourceUrl") ?? "").trim(),
    },
    env.APP_ENV,
  );
  redirect(`/${locale}/admin/repo-sazby?result=${result.ok ? "SAVED" : result.code}`);
}
