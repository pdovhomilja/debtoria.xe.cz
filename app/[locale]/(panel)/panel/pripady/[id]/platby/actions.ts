"use server";

import { redirect } from "next/navigation";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { guard } from "@/lib/services/guard";
import { recordPayment, setAllocationMode } from "@/lib/services/debtor-payments";
import { setInterestSettings } from "@/lib/services/interest";
import { setPayeeIban } from "@/lib/services/debtor";

const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();

// A debtor payment typed from the bank statement on the Platby tab (B04).
export async function recordPaymentAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = field(formData, "locale") || "cs";
  const caseId = field(formData, "caseId");
  const back = (code: string) => redirect(`/${locale}/panel/pripady/${caseId}/platby?result=${code}`);

  const allowed = await guard(user.id, "payment.record", { kind: "case", caseId });
  if (!allowed.ok) back(allowed.code);
  const result = await recordPayment(
    user.id,
    caseId,
    { paidOn: field(formData, "paidOn"), amount: field(formData, "amount").replace(/\s/g, "").replace(",", "."), externalRef: field(formData, "externalRef") },
    env.APP_ENV,
  );
  back(result.ok ? "RECORDED" : result.code);
}

// STATUTORY (§ 1932 by debtor kind) or PRINCIPAL_ONLY with the recorded reason (B04).
export async function setAllocationModeAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = field(formData, "locale") || "cs";
  const caseId = field(formData, "caseId");
  const back = (code: string) => redirect(`/${locale}/panel/pripady/${caseId}/platby?result=${code}`);

  const allowed = await guard(user.id, "payment.record", { kind: "case", caseId });
  if (!allowed.ok) back(allowed.code);
  const result = await setAllocationMode(
    user.id,
    caseId,
    field(formData, "mode") === "PRINCIPAL_ONLY" ? { mode: "PRINCIPAL_ONLY", reason: field(formData, "reason") } : { mode: "STATUTORY" },
    env.APP_ENV,
  );
  back(result.ok ? "MODE_SET" : result.code);
}

// The interest mode (none, statutory, contractual with its rate and source) and § 3 costs (B05).
export async function setInterestSettingsAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = field(formData, "locale") || "cs";
  const caseId = field(formData, "caseId");
  const back = (code: string) => redirect(`/${locale}/panel/pripady/${caseId}/platby?result=${code}`);

  const allowed = await guard(user.id, "payment.record", { kind: "case", caseId });
  if (!allowed.ok) back(allowed.code);
  const mode = field(formData, "interestMode");
  const recoveryCosts = formData.get("recoveryCosts") === "on";
  const result = await setInterestSettings(
    user.id,
    caseId,
    mode === "CONTRACTUAL"
      ? { mode, ratePct: field(formData, "ratePct").replace(",", "."), source: field(formData, "source"), recoveryCosts }
      : { mode: mode === "STATUTORY" ? "STATUTORY" : "NONE", recoveryCosts },
    env.APP_ENV,
  );
  back(result.ok ? "INTEREST_SET" : result.code);
}

// The payee account the debtor page shows with VS and QR Platba (B10).
export async function setPayeeIbanAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = field(formData, "locale") || "cs";
  const caseId = field(formData, "caseId");
  const back = (code: string) => redirect(`/${locale}/panel/pripady/${caseId}/platby?result=${code}`);

  const allowed = await guard(user.id, "payment.record", { kind: "case", caseId });
  if (!allowed.ok) back(allowed.code);
  const result = await setPayeeIban(user.id, caseId, field(formData, "iban"), env.APP_ENV);
  back(result.ok ? "PAYEE_SET" : result.code === "INVALID" ? "INVALID_IBAN" : result.code);
}
