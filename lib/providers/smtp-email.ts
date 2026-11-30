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
