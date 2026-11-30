import type { SmsMessage, SmsProvider, SmsReceipt } from "@/lib/providers/types";

// Sandbox SMS gateway (B12): accepts every message unless `outage` is on, keyed by the idempotency key
// like a real gateway. `receipt()` builds the delivery receipt the gateway would post back, so a test
// can replay it as often as it likes.
export class FakeSmsProvider implements SmsProvider {
  readonly name = "fake-sms";
  outage = false;
  readonly sent: (SmsMessage & { providerRef: string })[] = [];

  async send(m: SmsMessage) {
    if (this.outage) throw new Error("fake sms outage");
    const known = this.sent.find((s) => s.idempotencyKey === m.idempotencyKey);
    if (known) return { providerRef: known.providerRef };
    const providerRef = `fake-sms-${this.sent.length + 1}-${m.idempotencyKey}`;
    this.sent.push({ ...m, providerRef });
    return { providerRef };
  }

  receipt(providerRef: string, status: SmsReceipt["status"] = "DELIVERED"): SmsReceipt {
    return { providerRef, status };
  }
}

export const fakeSmsProvider = new FakeSmsProvider();
