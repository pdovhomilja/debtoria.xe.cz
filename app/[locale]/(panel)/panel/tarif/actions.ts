"use server";

import { redirect } from "next/navigation";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { guard } from "@/lib/services/guard";
import { checkout, startTrial } from "@/lib/services/subscriptions";

function read(formData: FormData) {
  const locale = String(formData.get("locale") ?? "cs");
  const period = formData.get("period") === "YEAR" ? ("YEAR" as const) : ("MONTH" as const);
  return { locale, period, planCode: String(formData.get("planCode") ?? ""), back: `/${locale}/panel/tarif?period=${period}` };
}

// A free trial of a paid plan (B02).
export async function startTrialAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const { period, planCode, back } = read(formData);
  const allowed = await guard(user.id, "plan.choose", { kind: "org", orgId: org.id });
  if (!allowed.ok) redirect(`${back}&result=${allowed.code}`);
  const result = await startTrial(user.id, org.id, planCode, period, env.APP_ENV);
  redirect(`${back}&result=${result.ok ? "TRIAL_STARTED" : result.code}`);
}

// Pays the plan for the chosen period through the billing provider (sandbox: the fake checkout).
export async function checkoutAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const { period, planCode, back } = read(formData);
  const allowed = await guard(user.id, "plan.choose", { kind: "org", orgId: org.id });
  if (!allowed.ok) redirect(`${back}&result=${allowed.code}`);
  const result = await checkout(user.id, org.id, planCode, period, env.APP_ENV);
  redirect(`${back}&result=${result.ok ? "PAID" : result.code}`);
}
