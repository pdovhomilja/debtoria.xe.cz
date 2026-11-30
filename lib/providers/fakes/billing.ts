import type { BillingProvider } from "@/lib/providers/types";

type Invoice = Parameters<BillingProvider["createInvoice"]>[0] & { invoiceRef: string };

// Sandbox billing: invoices kept in memory, keyed by the idempotency key like Stripe does. `outage`
// makes every call throw (T22); `calls` counts attempts, `invoices` what was actually issued.
export class FakeBillingProvider implements BillingProvider {
  readonly name = "fake";
  outage = false;
  calls = 0;
  readonly invoices = new Map<string, Invoice>();

  async createInvoice(i: Parameters<BillingProvider["createInvoice"]>[0]) {
    this.calls++;
    if (this.outage) throw new Error("fake billing outage");
    const known = this.invoices.get(i.idempotencyKey);
    if (known) return { invoiceRef: known.invoiceRef };
    const invoiceRef = `fake-inv-${this.invoices.size + 1}-${i.idempotencyKey}`;
    this.invoices.set(i.idempotencyKey, { ...i, invoiceRef });
    return { invoiceRef };
  }

  // Sandbox checkout: always paid at once, unless the outage switch is on.
  readonly checkouts: Parameters<BillingProvider["checkout"]>[0][] = [];

  async checkout(i: Parameters<BillingProvider["checkout"]>[0]) {
    this.calls++;
    if (this.outage) throw new Error("fake billing outage");
    this.checkouts.push(i);
    return { paid: true as const, providerRef: `fake-sub-${this.checkouts.length}-${i.orgId}` };
  }
}

export const fakeBillingProvider = new FakeBillingProvider();
