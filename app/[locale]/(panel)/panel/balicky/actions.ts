"use server";

import { redirect } from "next/navigation";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { guard } from "@/lib/services/guard";
import { orderPackage } from "@/lib/services/packages";

// Orders a package for the firm (B12). The idempotency key comes from the rendered form, so a double
// click orders once.
export async function orderPackageAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const back = `/${String(formData.get("locale") ?? "cs")}/panel/balicky`;
  const allowed = await guard(user.id, "order.place", { kind: "org", orgId: org.id });
  if (!allowed.ok) redirect(`${back}?result=${allowed.code}`);
  const result = await orderPackage(user.id, org.id, String(formData.get("packageCode") ?? ""), String(formData.get("idempotencyKey") ?? ""), env.APP_ENV);
  redirect(`${back}?result=${result.ok ? "ORDERED" : result.code}`);
}
