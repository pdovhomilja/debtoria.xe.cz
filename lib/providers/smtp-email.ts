import { createHmac, timingSafeEqual } from "node:crypto";
import nodemailer from "nodemailer";
import type { EmailMessage, EmailProvider } from "@/lib/providers/types";

// Real e-mail over SMTP (B09): Resend SMTP (smtps://resend:<API key>@smtp.resend.com:465) or any
// server. url = SMTP_URL; timeouts keep a dead server from holding the request for minutes.
export class SmtpEmailProvider implements EmailProvider {
  readonly name = "smtp";
  private transport;

  constructor(private readonly opts: { url: string; from: string }) {
    this.transport = nodemailer.createTransport({ url: opts.url, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 30_000 });
  }

  async send(m: EmailMessage): Promise<{ providerRef: string }> {
    const info = await this.transport.sendMail({
      from: this.opts.from,
      to: m.to,
      subject: m.subject,
      text: m.text,
      attachments: m.attachments,
      headers: { "X-Debtoria-Idempotency-Key": m.idempotencyKey },
    });
    return { providerRef: info.messageId };
  }
}

// The provider's bounce webhook (E02), Resend's format: JSON events signed the Standard Webhooks
// (Svix) way. svix-signature holds `v1,<base64>` entries (space-separated); each is
// HMAC-SHA256(base64-decoded key after "whsec_", `${svix-id}.${svix-timestamp}.${body}`) of the raw body.
// A bounce or a complaint names the mail by its Message-ID (= Dispatch.providerRef); other events → null kind.
const WEBHOOK_TOLERANCE_S = 300;
export type EmailEvent = { kind: "bounce" | "complaint"; messageId: string } | { kind: null };

export function parseEmailWebhook(body: string, headers: Headers, secret: string, now = Date.now()): EmailEvent | null {
  const id = headers.get("svix-id");
  const ts = headers.get("svix-timestamp");
  const signatures = headers.get("svix-signature");
  if (!id || !ts || !signatures || !/^\d+$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > WEBHOOK_TOLERANCE_S) return null;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest();
  const ok = signatures.split(" ").some((s) => {
    const [version, sig] = s.split(",", 2);
    const given = Buffer.from(sig ?? "", "base64");
    return version === "v1" && given.length === expected.length && timingSafeEqual(given, expected);
  });
  if (!ok) return null;
  const event = JSON.parse(body) as { type?: string; data?: { message_id?: string } };
  const kind = event.type === "email.bounced" ? "bounce" : event.type === "email.complained" ? "complaint" : null;
  const messageId = event.data?.message_id;
  return kind && messageId ? { kind, messageId } : { kind: null };
}
