"use server";

import { redirect } from "next/navigation";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { guard } from "@/lib/services/guard";
import { closeWantedProfile, placeBindingOffer, saveWantedProfile } from "@/lib/services/offers";

const BUY = (locale: string) => `/${locale}/panel/prodat/kupuji`;
const field = (formData: FormData, name: string) => {
  const v = String(formData.get(name) ?? "").trim();
  return v === "" ? undefined : v;
};

// "Odeslat závaznou nabídku" (D02): the buyer's price on a SELL offer; opens the deal it made.
export async function placeBindingOfferAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const offerId = String(formData.get("offerId") ?? "");
  const back = (code: string) => redirect(`${BUY(locale)}/${encodeURIComponent(offerId)}?refused=${code}`);

  const allowed = await guard(user.id, "offer.placeBinding", { kind: "org", orgId: org.id });
  if (!allowed.ok) back(allowed.code);
  const result = await placeBindingOffer(user.id, org.id, offerId, { price: field(formData, "price") }, env.APP_ENV);
  if (!result.ok) back(result.code);
  else redirect(`/${locale}/panel/dohoda/${encodeURIComponent(result.dealId)}`);
}

// "Uložit hledání" (D02).
export async function saveWantedProfileAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const allowed = await guard(user.id, "wanted.save", { kind: "org", orgId: org.id });
  if (!allowed.ok) redirect(`${BUY(locale)}?refused=${allowed.code}`);
  const input = {
    minAmount: field(formData, "minAmount"),
    maxAmount: field(formData, "maxAmount"),
    claimTypes: formData.getAll("claimTypes").map(String),
  };
  const result = await saveWantedProfile(user.id, org.id, input, env.APP_ENV);
  redirect(result.ok ? BUY(locale) : `${BUY(locale)}?refused=${result.code}`);
}

// "Zrušit" on a saved search (D02).
export async function closeWantedProfileAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const allowed = await guard(user.id, "wanted.save", { kind: "org", orgId: org.id });
  if (!allowed.ok) redirect(`${BUY(locale)}?refused=${allowed.code}`);
  const result = await closeWantedProfile(user.id, org.id, String(formData.get("id") ?? ""), env.APP_ENV);
  redirect(result.ok ? BUY(locale) : `${BUY(locale)}?refused=${result.code}`);
}
