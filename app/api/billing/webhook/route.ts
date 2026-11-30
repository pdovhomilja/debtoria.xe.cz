import { env } from "@/lib/env";
import { billingProvider } from "@/lib/providers";
import { applyBillingEvent } from "@/lib/services/billing-events";

// Billing provider webhooks (B03). Only a signed event is read; each event ID is applied once.
export async function POST(request: Request) {
  const billing = billingProvider();
  if (!billing.parseWebhook) return Response.json({ error: "NOT_FOUND" }, { status: 404 });
  const event = billing.parseWebhook(await request.text(), request.headers.get("stripe-signature"));
  if (!event) return Response.json({ error: "BAD_SIGNATURE" }, { status: 400 });
  const result = await applyBillingEvent(billing.name, event, env.APP_ENV);
  if (!result.ok) return Response.json({ error: result.code }, { status: 400 });
  return Response.json({ received: true, duplicate: result.duplicate });
}
