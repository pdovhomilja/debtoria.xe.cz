import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { calculateInterest } from "@/lib/domain/interest";
import { renderLayout, templateFrame, BRAND } from "@/lib/templates/layout";
import { assignmentContract } from "@/lib/templates/assignment-contract";
import { assignmentNotice } from "@/lib/templates/assignment-notice";
import { awardContract } from "@/lib/templates/award-contract";
import { gdprNotice } from "@/lib/templates/gdpr-notice";
import { invoice } from "@/lib/templates/invoice";
import { mandate, agencyMandate } from "@/lib/templates/mandate";
import { settlement } from "@/lib/templates/settlement";
import { claimStatement, type DocumentInputs } from "@/lib/templates/claim-statement";
import { reminder } from "@/lib/templates/reminder";
import { presuitDraft } from "@/lib/templates/presuit-draft";
import { lawsuitDraft } from "@/lib/templates/lawsuit-draft";
import { evidenceList } from "@/lib/templates/evidence-list";

// U03: every generated document carries the Debtoria brand, never the old "Vymáhací agentury" name, and
// working drafts carry the "Pracovní návrh – vydává advokát" label (spec glossary: "always labelled").

const LABEL = "Pracovní návrh – vydává advokát";

const interest = calculateInterest({
  mode: "NONE",
  contractual: null,
  items: [{ id: "i1", sourceId: "FV-1", principal: 1_000_000, dueDate: "2026-01-15" }],
  payments: [],
  order: "BUSINESS",
  debtorKind: "BUSINESS",
  recoveryCosts: false,
  rates: [],
  asOf: "2026-06-01",
});
if (!interest.ok) throw new Error(interest.code);

const inputs: DocumentInputs = {
  asOf: "2026-06-01",
  reference: "CZ-2026-000001",
  currency: "CZK",
  creditor: { name: "Acme s.r.o.", vatId: "CZ12345678" },
  debtor: { name: "Beta s.r.o.", vatId: null, address: { street: "Dlouhá 1", city: "Praha", zip: "11000" } },
  interest: { mode: "NONE", basis: interest.basis, order: "BUSINESS", orderReason: null, items: interest.items },
  balance: interest.balance,
  caseFile: [],
  dispatches: [],
};

// The registry templates as documents.ts renders them: body + templateFrame of the seeded kind (prisma/document-templates.ts).
const registry = { kind: "WORKING_DRAFT", status: "PLACEHOLDER", id: "t1", version: 1 } as const;
const framed = (render: (i: DocumentInputs) => { title: string; body: string }, kind: Parameters<typeof templateFrame>[0]["kind"]) => {
  const r = render(inputs);
  return renderLayout(r.title, r.body, "CS", undefined, templateFrame({ ...registry, kind }));
};

const lang = ["CS", "SK", "EN"] as const;
const deal = { dealVersionId: "dv1", n: 1, termsHash: "abc", case: { reference: "CZ-2026-000001", balance: "10000.00", currency: "CZK" } };

const rendered: Record<string, { html: string; draft: boolean }> = {
  "claim-statement": { html: framed(claimStatement, "STATEMENT"), draft: false },
  reminder: { html: framed(reminder, "NOTICE"), draft: false },
  "presuit-draft": { html: framed(presuitDraft, "WORKING_DRAFT"), draft: true },
  "lawsuit-draft": { html: framed(lawsuitDraft, "WORKING_DRAFT"), draft: true },
  "evidence-list": { html: framed(evidenceList, "WORKING_DRAFT"), draft: true },
  "assignment-contract": {
    html: assignmentContract({ ...deal, assignor: "Acme s.r.o.", assignee: "Gama s.r.o.", price: { amount: "5000.00", currency: "CZK" }, packageSize: 1 }).html,
    draft: false,
  },
  "assignment-notice": { html: assignmentNotice({ ...deal, debtor: "Beta s.r.o.", assignor: "Acme s.r.o.", assignee: "Gama s.r.o." }).html, draft: false },
  "agency-mandate": {
    html: agencyMandate({ ...deal, owner: "Acme s.r.o.", agency: "Gama s.r.o.", commissionPct: "20", fixedCosts: null, scope: "AMICABLE", durationDays: 90, packageSize: 1 }).html,
    draft: false,
  },
};
for (const l of lang) {
  rendered[`mandate ${l}`] = {
    html: mandate({ language: l, creditor: { name: "Acme s.r.o.", registryId: "12345678", country: "CZ" }, debtor: { name: "Beta s.r.o.", amount: "10000.00", currency: "CZK", dueDate: "2026-01-15" } }).html,
    draft: false,
  };
  rendered[`award-contract ${l}`] = {
    html: awardContract({ language: l, caseReference: "CZ-2026-000001", creditorName: "Acme s.r.o.", agencyName: "Gama s.r.o.", amount: "10000.00", currency: "CZK", successFeePct: "20" }).html,
    draft: false,
  };
  rendered[`gdpr-notice ${l}`] = {
    html: gdprNotice({ language: l, controllerName: "Acme s.r.o.", processorName: BRAND.name, debtorName: "Beta s.r.o.", caseReference: "CZ-2026-000001" }).html,
    draft: false,
  };
  rendered[`invoice ${l}`] = {
    html: invoice({ language: l, invoiceNumber: "1", issueDate: "2026-01-01", description: "x", net: "1000.00", vatPct: "21.00", currency: "CZK", supplier: { name: "Acme s.r.o." }, customer: { name: "Gama s.r.o." } }).html,
    draft: false,
  };
  rendered[`settlement ${l}`] = {
    html: settlement({ language: l, caseReference: "CZ-2026-000001", creditorName: "Acme s.r.o.", debtorName: "Beta s.r.o.", amount: "6000.00", currency: "CZK", installments: 2, monthlyAmount: "3000.00", agreementDate: "2026-01-01" }).html,
    draft: false,
  };
}

describe("U03 generated documents carry the Debtoria brand", () => {
  it("every template module in lib/templates is rendered here", () => {
    const modules = readdirSync("lib/templates").map((f) => f.replace(/\.ts$/, "")).filter((m) => !["layout", "escape"].includes(m));
    const covered = new Set(Object.keys(rendered).map((k) => k.split(" ")[0]));
    // agency-mandate lives in mandate.ts
    expect(modules.filter((m) => !covered.has(m))).toEqual([]);
  });

  it.each(Object.keys(rendered))("%s: no 'Vymáhací agentury', Debtoria wordmark", (name) => {
    const { html } = rendered[name];
    expect(html).not.toMatch(/Vymáhací agentur/);
    expect(html).toContain(`<span class="wordmark">Debtoria</span>`);
  });

  it.each(Object.keys(rendered))("%s: the working-draft label only on working drafts", (name) => {
    const { html, draft } = rendered[name];
    if (draft) expect(html).toContain(LABEL);
    else expect(html).not.toContain(LABEL);
  });

  it("the document colours are the design tokens (tokens.css)", () => {
    const css = readFileSync("tokens.css", "utf8");
    const token = (name: string) => css.match(new RegExp(`--color-${name}:\\s*(#[0-9a-f]{6})`, "i"))?.[1]?.toLowerCase();
    expect(BRAND.colors).toEqual({ ink: token("ink"), accent: token("accent"), navy: token("navy"), rule: token("rule"), warm: token("warm") });
    const html = rendered["presuit-draft"].html;
    for (const hex of Object.values(BRAND.colors)) expect(html).toContain(hex);
  });
});
