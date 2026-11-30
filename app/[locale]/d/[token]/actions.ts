"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { env } from "@/lib/env";
import { DEBTOR_GRANT_COOKIE as GRANT_COOKIE, disputeDebt, notifyDebtorPayment, requestInstalments, sendDebtorOtp, verifyDebtorOtp } from "@/lib/services/debtor";

// Debtor portal actions (B10). The token is the only key; a case ID never comes from the form.
const field = (fd: FormData, k: string) => String(fd.get(k) ?? "").trim();
const back = (fd: FormData, code: string) => redirect(`/${field(fd, "locale") || "cs"}/d/${field(fd, "token")}?result=${code}`);
const grant = async () => (await cookies()).get(GRANT_COOKIE)?.value;

export async function notifyPaymentAction(formData: FormData): Promise<void> {
  const r = await notifyDebtorPayment(field(formData, "token"), env.APP_ENV);
  back(formData, r.ok ? "NOTICE_RECORDED" : r.code);
}

export async function sendOtpAction(formData: FormData): Promise<void> {
  const r = await sendDebtorOtp(field(formData, "token"), env.APP_ENV);
  back(formData, r.ok ? "OTP_SENT" : r.code);
}

export async function verifyOtpAction(formData: FormData): Promise<void> {
  const r = await verifyDebtorOtp(field(formData, "token"), field(formData, "code"), env.APP_ENV);
  if (r.ok) {
    (await cookies()).set(GRANT_COOKIE, r.grant, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 30 * 60 });
  }
  back(formData, r.ok ? "OTP_VERIFIED" : r.code);
}

export async function instalmentsAction(formData: FormData): Promise<void> {
  const r = await requestInstalments(field(formData, "token"), await grant(), { instalments: field(formData, "instalments"), message: field(formData, "message") }, env.APP_ENV);
  back(formData, r.ok ? "INSTALMENTS_REQUESTED" : r.code);
}

export async function disputeAction(formData: FormData): Promise<void> {
  const r = await disputeDebt(field(formData, "token"), await grant(), { message: field(formData, "message") }, env.APP_ENV);
  back(formData, r.ok ? "DISPUTED" : r.code);
}
