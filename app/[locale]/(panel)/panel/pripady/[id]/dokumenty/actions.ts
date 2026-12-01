"use server";

import { randomUUID } from "node:crypto";
import { redirect } from "next/navigation";
import { requireCreditorOrg } from "@/lib/authz";
import { env } from "@/lib/env";
import { guard } from "@/lib/services/guard";
import { CARD_DOCUMENTS, generateCaseDocument, uploadDocumentVersion } from "@/lib/services/documents";
import { orderDocument } from "@/lib/services/orders";
import { uploadRedactedVersion } from "@/lib/services/redaction";
import { sendPresuit, sendReminder } from "@/lib/services/dispatch";
import { activateReminders, resumeAfterDispute } from "@/lib/services/reminders";

// Upload on the case card's Dokumenty tab: a new OWNER_ONLY DocumentVersion (A08).
export async function uploadDocumentAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const caseId = String(formData.get("caseId") ?? "");
  const back = (code: string) => redirect(`/${locale}/panel/pripady/${caseId}/dokumenty?upload=${code}`);

  // Checked before the file is read; the service checks again before it stores anything.
  const allowed = await guard(user.id, "document.upload", { kind: "case", caseId });
  if (!allowed.ok) back(allowed.code);

  const file = formData.get("file");
  if (!(file instanceof File)) back("BAD_FILE");
  const upload = file as File;
  const result = await uploadDocumentVersion(
    user.id,
    caseId,
    { docType: String(formData.get("docType") ?? ""), file: { name: upload.name, type: upload.type, bytes: Buffer.from(await upload.arrayBuffer()) } },
    env.APP_ENV,
  );
  back(result.ok ? "UPLOADED" : result.code);
}

// A redacted copy of an original for sharing (A14): flattened by the server, then reviewed by support.
export async function uploadRedactedAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const caseId = String(formData.get("caseId") ?? "");
  const back = (code: string) => redirect(`/${locale}/panel/pripady/${caseId}/dokumenty?redact=${code}`);

  const allowed = await guard(user.id, "document.upload", { kind: "case", caseId });
  if (!allowed.ok) back(allowed.code);

  const file = formData.get("file");
  if (!(file instanceof File)) back("BAD_FILE");
  const upload = file as File;
  const result = await uploadRedactedVersion(
    user.id,
    caseId,
    { sourceVersionId: String(formData.get("sourceVersionId") ?? ""), file: { type: upload.type, bytes: Buffer.from(await upload.arrayBuffer()) } },
    env.APP_ENV,
  );
  back(result.ok ? "REDACTED" : result.code);
}

// "Připravit dokument" (U01): the card's button generates the reminder or a working draft by the
// generator's own checks. A document outside the plan goes through the one-off order (B13) at the
// price-list price at the time of the click; the idempotency key comes from the rendered form, so a
// double click charges once.
export async function generateDocumentAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const caseId = String(formData.get("caseId") ?? "");
  const back = (code: string) => redirect(`/${locale}/panel/pripady/${caseId}/dokumenty?generate=${code}`);

  const allowed = await guard(user.id, "document.upload", { kind: "case", caseId });
  if (!allowed.ok) back(allowed.code);

  const type = CARD_DOCUMENTS.find((d) => d === formData.get("type"));
  if (!type) back("NOT_FOUND");
  const result =
    formData.get("order") === "1"
      ? await orderDocument(user.id, caseId, type!, String(formData.get("idempotencyKey") ?? "") || randomUUID(), env.APP_ENV)
      : await generateCaseDocument(user.id, caseId, type!, env.APP_ENV);
  back(result.ok ? "GENERATED" : result.code);
}

// "Odeslat upomínku" (B09): the owner's click sends the current reminder to the debtor's e-mail.
// The idempotency key comes from the rendered form, so a double click sends once.
export async function sendReminderAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const caseId = String(formData.get("caseId") ?? "");
  const back = (code: string) => redirect(`/${locale}/panel/pripady/${caseId}/dokumenty?send=${code}`);

  const allowed = await guard(user.id, "dispatch.send", { kind: "case", caseId });
  if (!allowed.ok) back(allowed.code);

  const result = await sendReminder(user.id, String(formData.get("versionId") ?? ""), String(formData.get("idempotencyKey") ?? "") || randomUUID(), env.APP_ENV);
  back(result.ok ? "SENT" : result.code);
}

// "Odeslat předžalobní výzvu" (B15): the owner's click sends the current attorney-issued pre-suit letter.
export async function sendPresuitAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const caseId = String(formData.get("caseId") ?? "");
  const back = (code: string) => redirect(`/${locale}/panel/pripady/${caseId}/dokumenty?presuit=${code}`);

  const allowed = await guard(user.id, "dispatch.send", { kind: "case", caseId });
  if (!allowed.ok) back(allowed.code);

  const result = await sendPresuit(user.id, String(formData.get("versionId") ?? ""), String(formData.get("idempotencyKey") ?? "") || randomUUID(), env.APP_ENV);
  back(result.ok ? "SENT" : result.code);
}

// "Zapnout automatické upomínky" (B11): the owner's instruction for the paid SMS sequence.
export async function activateRemindersAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const caseId = String(formData.get("caseId") ?? "");
  const back = (code: string) => redirect(`/${locale}/panel/pripady/${caseId}/dokumenty?auto=${code}`);

  const allowed = await guard(user.id, "dispatch.send", { kind: "case", caseId });
  if (!allowed.ok) back(allowed.code);

  const result = await activateReminders(user.id, caseId, env.APP_ENV);
  back(result.ok ? "ACTIVATED" : result.code);
}

// "Obnovit" after a dispute (B11, spec §6): the owner resumes with a reason.
export async function resumeAfterDisputeAction(formData: FormData): Promise<void> {
  const { user } = await requireCreditorOrg();
  const locale = String(formData.get("locale") ?? "cs");
  const caseId = String(formData.get("caseId") ?? "");
  const back = (code: string) => redirect(`/${locale}/panel/pripady/${caseId}/dokumenty?auto=${code}`);

  const allowed = await guard(user.id, "dispute.resume", { kind: "case", caseId });
  if (!allowed.ok) back(allowed.code);

  const result = await resumeAfterDispute(user.id, caseId, String(formData.get("reason") ?? ""), env.APP_ENV);
  back(result.ok ? "RESUMED" : result.code);
}
