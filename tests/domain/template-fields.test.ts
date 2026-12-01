import { describe, expect, it } from "vitest";
import { missingFields, requiredFieldsSchema, type CaseFacts } from "@/lib/domain/template-fields";
import { templateFrame } from "@/lib/templates/layout";

const facts: CaseFacts = {
  reference: "CZ-2026-000001",
  creditor: { name: "Firma A s.r.o." },
  debtor: { name: "Modrá Kotva Logistik s.r.o.", address: { street: "Smyšlená 12", city: "Kotvice", zip: "999 01" } },
  items: [{ confirmed: true }, { confirmed: true }],
  interestOk: true,
};
const ALL = ["case.reference", "creditor.name", "debtor.name", "debtor.address", "claimItems", "interest"] as const;

describe("missingFields (B06)", () => {
  it("complete confirmed data → nothing missing", () => {
    expect(missingFields(ALL, facts)).toEqual([]);
  });

  it("no address, a half address, a blank name → listed in the template's order", () => {
    expect(missingFields(ALL, { ...facts, debtor: { name: "X", address: null } })).toEqual(["debtor.address"]);
    expect(missingFields(ALL, { ...facts, debtor: { name: " ", address: { street: "Smyšlená 12", city: "", zip: "999 01" } } })).toEqual(["debtor.name", "debtor.address"]);
  });

  it("no items, or one not confirmed by the user → claimItems; no interest result → interest", () => {
    expect(missingFields(ALL, { ...facts, items: [] })).toEqual(["claimItems"]);
    expect(missingFields(ALL, { ...facts, items: [{ confirmed: true }, { confirmed: false }], interestOk: false })).toEqual(["claimItems", "interest"]);
  });

  it("only the fields the template requires are checked", () => {
    expect(missingFields(["debtor.name"], { ...facts, debtor: { name: "X", address: null } })).toEqual([]);
  });

  it("the stored list must name known fields", () => {
    expect(requiredFieldsSchema.safeParse(["debtor.address"]).success).toBe(true);
    expect(requiredFieldsSchema.safeParse(["debtor.iban"]).success).toBe(false);
  });
});

describe("templateFrame (spec §11)", () => {
  const t = { id: "tpl1", version: 3 };
  it("WORKING_DRAFT: the working-draft header and watermark; PLACEHOLDER adds ZKUŠEBNÍ VZOR; meta names template, version, status", () => {
    const f = templateFrame({ ...t, kind: "WORKING_DRAFT", status: "PLACEHOLDER" });
    expect(f.banners).toEqual(["Pracovní návrh – vydává advokát. Tento text není právním výstupem advokáta. Neodesílat, nepodávat.", "ZKUŠEBNÍ VZOR"]);
    expect(f.watermark).toBe("PRACOVNÍ NÁVRH");
    expect(f.meta).toContain("tpl1");
    expect(f.meta).toContain("verze 3");
    expect(f.meta).toContain("zkušební vzor");
  });

  it("an approved statement has no banner and no watermark", () => {
    const f = templateFrame({ ...t, kind: "STATEMENT", status: "ATTORNEY_APPROVED" });
    expect(f.banners).toEqual([]);
    expect(f.watermark).toBeNull();
    expect(f.meta).toContain("schváleno advokátem");
  });
});
