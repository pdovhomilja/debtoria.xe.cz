"use server";

import { redirect } from "next/navigation";
import { requireRole } from "@/lib/authz";
import { env } from "@/lib/env";
import { issueDocument, respondToOrder, type AttorneyResponse } from "@/lib/services/legal-orders";

// The attorney accepts (declaring no conflict, with an own price note), declines, or asks for more
// information. The service checks that the order is this attorney's and the status allows it.
export async function respondToOrderAction(formData: FormData): Promise<void> {
  const { user } = await requireRole("ATTORNEY");
  const locale = String(formData.get("locale") ?? "cs");
  const orderId = String(formData.get("orderId") ?? "");
  const decision = String(formData.get("decision") ?? "");
  const response: AttorneyResponse | null =
    decision === "ACCEPT"
      ? { decision, conflictFree: formData.get("conflictFree") === "on", priceNote: String(formData.get("priceNote") ?? "") }
      : decision === "DECLINE"
        ? { decision }
        : decision === "NEEDS_INFO" && String(formData.get("question") ?? "").trim()
          ? { decision, question: String(formData.get("question")) }
          : null;
  const result = response ? await respondToOrder(user.id, orderId, response, env.APP_ENV) : { ok: false as const, code: "INVALID" };
  redirect(`/${locale}/attorney/zakazky/${orderId}?result=${result.ok ? result.status : result.code}`);
}

// The attorney uploads the issued version (B15). The service checks the order, its status and the file.
export async function issueDocumentAction(formData: FormData): Promise<void> {
  const { user } = await requireRole("ATTORNEY");
  const locale = String(formData.get("locale") ?? "cs");
  const orderId = String(formData.get("orderId") ?? "");
  const file = formData.get("file");
  const result =
    file instanceof File ? await issueDocument(user.id, orderId, { type: file.type, bytes: Buffer.from(await file.arrayBuffer()) }, env.APP_ENV) : { ok: false as const, code: "BAD_FILE" };
  redirect(`/${locale}/attorney/zakazky/${orderId}?result=${result.ok ? "ISSUED" : result.code}`);
}
