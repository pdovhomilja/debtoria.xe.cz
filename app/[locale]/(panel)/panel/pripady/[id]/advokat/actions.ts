"use server";

import { redirect } from "next/navigation";
import type { LegalOrderScope } from "@prisma/client";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { guard } from "@/lib/services/guard";
import { answerInfoRequest, orderLegalReview } from "@/lib/services/legal-orders";

// "Objednat posouzení" (B14): the owner's explicit order of a verified attorney, with the chosen documents.
export async function orderLegalReviewAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const caseId = String(formData.get("caseId") ?? "");
  const back = (code: string) => redirect(`/${locale}/panel/pripady/${caseId}/advokat?result=${code}`);

  const allowed = await guard(user.id, "legal.order", { kind: "case", caseId });
  if (!allowed.ok) back(allowed.code);

  const scope = String(formData.get("scope") ?? "");
  if (scope !== "REVIEW_PRESUIT" && scope !== "REVIEW_LAWSUIT") back("INVALID");
  const result = await orderLegalReview(
    user.id,
    caseId,
    { attorneyUserId: String(formData.get("attorneyUserId") ?? ""), scope: scope as LegalOrderScope, docVersionIds: formData.getAll("docVersionIds").map(String) },
    env.APP_ENV,
  );
  back(result.ok ? "ORDERED" : result.code);
}

// The client's answer to the attorney's question, optionally sharing more documents.
export async function answerInfoRequestAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const caseId = String(formData.get("caseId") ?? "");
  const back = (code: string) => redirect(`/${locale}/panel/pripady/${caseId}/advokat?result=${code}`);

  const allowed = await guard(user.id, "legal.order", { kind: "case", caseId });
  if (!allowed.ok) back(allowed.code);

  const result = await answerInfoRequest(
    user.id,
    String(formData.get("orderId") ?? ""),
    { reply: String(formData.get("reply") ?? ""), addDocVersionIds: formData.getAll("docVersionIds").map(String) },
    env.APP_ENV,
  );
  back(result.ok ? "ANSWERED" : result.code);
}
