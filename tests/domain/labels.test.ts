import { describe, expect, it } from "vitest";
import type { Dict } from "@/lib/i18n/t";
import { fmtPct } from "@/lib/i18n/format";
import { documentLabel } from "@/lib/i18n/labels";
import cs from "@/lib/i18n/dictionaries/cs.json";
import en from "@/lib/i18n/dictionaries/en.json";

const nbsp = (s: string) => s.replace(/\s/g, " ");

describe("fmtPct: one percentage format per locale (U02)", () => {
  it("cs: a space before %, a decimal comma, no trailing zeros", () => {
    expect(nbsp(fmtPct("20.00", "cs"))).toBe("20 %");
    expect(nbsp(fmtPct("20.5", "cs"))).toBe("20,5 %");
    expect(nbsp(fmtPct(12.25, "cs"))).toBe("12,25 %");
  });
  it("en: no space, a decimal point", () => {
    expect(fmtPct("20.50", "en")).toBe("20.5%");
  });
});

describe("documentLabel: a document version as a person names it (U02)", () => {
  const c = cs as Dict;
  it("an invoice with its number is 'Faktura č. …', never a version", () => {
    expect(documentLabel(c, "cs", { docType: "invoice", version: 3 }, "2026001")).toBe("Faktura č. 2026001");
    expect(documentLabel(en as Dict, "en", { docType: "invoice", version: 3 }, "2026001")).toBe("Invoice no. 2026001");
  });
  it("an invoice without a known number (a redacted copy) is numbered in order, not as a version", () => {
    expect(documentLabel(c, "cs", { docType: "invoice-redacted", version: 2 })).toBe("Faktura 2");
  });
  it("generated and issued documents keep their version", () => {
    expect(documentLabel(c, "cs", { docType: "reminder", version: 1 })).toBe("Upomínka · v1");
    expect(documentLabel(c, "cs", { docType: "presuit-draft", version: 2 })).toBe("Pracovní návrh předžalobní výzvy · v2");
    expect(documentLabel(c, "cs", { docType: "lawsuit-draft", version: 1 })).toBe("Pracovní návrh žaloby · v1");
    expect(documentLabel(c, "cs", { docType: "presuit-issued", version: 1 })).toBe("Předžalobní výzva (vydaná advokátem) · v1");
  });
  it("an unknown type falls back to the generic label, never the key", () => {
    expect(documentLabel(c, "cs", { docType: "INVOICE", version: 1 })).toBe("Dokument · v1");
  });
});
