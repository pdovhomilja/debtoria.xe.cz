import { env } from "@/lib/env";
import { parseEmailWebhook } from "@/lib/providers/smtp-email";
import { recordEmailBounce } from "@/lib/services/dispatch";

// The e-mail provider's bounce/complaint webhook (E02). Only a signed event is read; without
// EMAIL_WEBHOOK_SECRET nothing is accepted. Events for mail we didn't send answer 200 so the provider stops retrying.
export async function POST(request: Request) {
  if (!env.EMAIL_WEBHOOK_SECRET) return Response.json({ error: "WEBHOOK_DISABLED" }, { status: 503 });
  const event = parseEmailWebhook(await request.text(), request.headers, env.EMAIL_WEBHOOK_SECRET);
  if (!event) return Response.json({ error: "BAD_SIGNATURE" }, { status: 401 });
  if (!event.kind) return Response.json({ received: true, ignored: true });
  return Response.json({ received: true, ...(await recordEmailBounce(event.messageId, event.kind, env.APP_ENV)) });
}
