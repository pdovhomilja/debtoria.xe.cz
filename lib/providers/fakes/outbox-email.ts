import { db } from "@/lib/db";
import { sha256hex } from "@/lib/ids";
import type { EmailProvider } from "@/lib/providers/types";

// Sandbox e-mail (B09): nothing leaves the server; the message lands in OutboxEmail (/admin/outbox).
// A repeated idempotencyKey returns the first row instead of writing a second one.
export const outboxEmailProvider: EmailProvider = {
  name: "outbox",
  async send(m) {
    const attachments = m.attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, size: a.content.length, sha256: sha256hex(a.content) }));
    const row = await db.outboxEmail.upsert({
      where: { idempotencyKey: m.idempotencyKey },
      create: { to: m.to, subject: m.subject, text: m.text, attachments, idempotencyKey: m.idempotencyKey },
      update: {},
      select: { id: true },
    });
    return { providerRef: row.id };
  },
};
