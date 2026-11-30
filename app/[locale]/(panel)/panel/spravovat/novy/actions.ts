"use server";

import { redirect } from "next/navigation";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { guard } from "@/lib/services/guard";
import { activateCase, addClaimItem, confirmClaimItem, createClaimCase, updateClaimItem, type ClaimItemInput } from "@/lib/services/claims";

const text = (fd: FormData, k: string) => {
  const v = String(fd.get(k) ?? "").trim();
  return v === "" ? undefined : v;
};

function itemInput(fd: FormData): ClaimItemInput {
  return {
    sourceId: text(fd, "sourceId") ?? "",
    principal: (text(fd, "principal") ?? "").replace(/\s/g, "").replace(",", "."),
    issueDate: text(fd, "issueDate"),
    dueDate: text(fd, "dueDate") ?? "",
    description: text(fd, "description"),
  };
}

// Step 1 of the intake wizard: the debtor and its kind → a DRAFT case (B01).
export async function createClaimCaseAction(formData: FormData): Promise<void> {
  const { user, org } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const allowed = await guard(user.id, "case.create", { kind: "org", orgId: org.id });
  if (!allowed.ok) redirect(`/${locale}/panel/spravovat/novy?result=FORBIDDEN`);

  const street = text(formData, "street");
  const city = text(formData, "city");
  const zip = text(formData, "zip");
  const result = await createClaimCase(
    user.id,
    org.id,
    {
      debtor: {
        type: formData.get("debtorType") === "INDIVIDUAL" ? "INDIVIDUAL" : "COMPANY",
        name: text(formData, "name") ?? "",
        countryCode: formData.get("countryCode") === "SK" ? "SK" : "CZ",
        vatId: text(formData, "vatId"),
        email: text(formData, "email"),
        address: street || city || zip ? { street: street ?? "", city: city ?? "", zip: zip ?? "" } : undefined,
      },
      debtorKind: formData.get("debtorKind") === "CONSUMER" ? "CONSUMER" : "BUSINESS",
    },
    env.APP_ENV,
  );
  redirect(result.ok ? `/${locale}/panel/spravovat/novy/${result.caseId}` : `/${locale}/panel/spravovat/novy?result=${result.code}`);
}

// Step 2: one invoice typed next to its PDF. A known invoice number comes back as a duplicate.
export async function addClaimItemAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const caseId = String(formData.get("caseId") ?? "");
  const base = `/${locale}/panel/spravovat/novy/${caseId}`;
  const allowed = await guard(user.id, "claim.edit", { kind: "case", caseId });
  if (!allowed.ok) redirect(`${base}?result=${allowed.code}`);

  const file = formData.get("file");
  const upload = file instanceof File && file.size > 0 ? file : null;
  if (upload && upload.type !== "application/pdf") redirect(`${base}?result=BAD_FILE`);
  const result = await addClaimItem(
    user.id,
    caseId,
    itemInput(formData),
    upload ? { name: upload.name, type: upload.type, bytes: Buffer.from(await upload.arrayBuffer()) } : null,
    env.APP_ENV,
  );
  if (result.ok) redirect(`${base}?result=ADDED`);
  if (result.code === "DUPLICATE") redirect(`${base}?dup=${result.existing.itemId}`);
  redirect(`${base}?result=${result.code}`);
}

export async function updateClaimItemAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const caseId = String(formData.get("caseId") ?? "");
  const itemId = String(formData.get("itemId") ?? "");
  const base = `/${locale}/panel/spravovat/novy/${caseId}`;
  const allowed = await guard(user.id, "claim.edit", { kind: "case", caseId });
  if (!allowed.ok) redirect(`${base}?result=${allowed.code}`);

  const result = await updateClaimItem(user.id, itemId, itemInput(formData), env.APP_ENV);
  if (result.ok) redirect(`${base}?result=UPDATED`);
  if (result.code === "DUPLICATE") redirect(`${base}?dup=${result.existing.itemId}`);
  redirect(`${base}?result=${result.code}`);
}

// Step 3: confirm one item as typed.
export async function confirmClaimItemAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const caseId = String(formData.get("caseId") ?? "");
  const base = `/${locale}/panel/spravovat/novy/${caseId}`;
  const allowed = await guard(user.id, "claim.edit", { kind: "case", caseId });
  if (!allowed.ok) redirect(`${base}?result=${allowed.code}`);

  const result = await confirmClaimItem(user.id, String(formData.get("itemId") ?? ""), env.APP_ENV);
  redirect(`${base}?result=${result.ok ? "CONFIRMED" : result.code}`);
}

// DRAFT → ACTIVE: uses one slot (a bought case none), then the case card takes over.
export async function activateCaseAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const caseId = String(formData.get("caseId") ?? "");
  const base = `/${locale}/panel/spravovat/novy/${caseId}`;
  const allowed = await guard(user.id, "case.activate", { kind: "case", caseId });
  if (!allowed.ok) redirect(`${base}?result=${allowed.code}`);

  const result = await activateCase(user.id, caseId, env.APP_ENV);
  redirect(result.ok ? `/${locale}/panel/pripady/${caseId}/polozky` : `${base}?result=${result.code}`);
}
