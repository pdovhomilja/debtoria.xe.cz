import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { caseCard, type CaseCardRow } from "@/lib/domain/case-card";

const legacy: CaseCardRow = {
  id: "c1",
  reference: "CZ-2026-000001",
  origin: "LEGACY",
  manageStage: "LEGACY",
  status: "IN_COLLECTION",
  collectionStatus: "AWARDED",
  disputeState: "NONE",
  debtorKind: "BUSINESS",
  amount: new Prisma.Decimal("125000.50"),
  currency: "CZK",
  dueDate: new Date("2026-06-29T00:00:00Z"),
  description: "Faktura 2026-014",
  createdAt: new Date("2026-07-01T10:00:00Z"),
  debtor: { name: "Synthetic s.r.o.", type: "COMPANY" },
  evidence: [
    { id: "e1", kind: "invoice", fileName: "faktura.pdf", objectKey: "cases/c1/secret-key.pdf", createdAt: new Date("2026-07-02T10:00:00Z") },
  ],
  documents: [{ id: "g1", type: "MANDATE", objectKey: "docs/g1.pdf", createdAt: new Date("2026-07-01T11:00:00Z") }],
  versions: [],
  payments: [
    { id: "p1", amount: new Prisma.Decimal("1000.00"), currency: "CZK", method: "bank", status: "RECEIVED", receivedAt: new Date("2026-08-01T00:00:00Z") },
  ],
  events: [
    { id: "ev1", type: "state_change", fromState: "DRAFT", toState: "PENDING_SIGNATURE", createdAt: new Date("2026-07-01T10:05:00Z") },
  ],
};

describe("caseCard projection", () => {
  it("shows a legacy case's live status as its collection status", () => {
    expect(caseCard(legacy).overview).toMatchObject({
      reference: "CZ-2026-000001",
      origin: "LEGACY",
      manageStage: "LEGACY",
      collectionStatus: "IN_COLLECTION",
      disputeState: "NONE",
      debtorKind: "BUSINESS",
      debtorName: "Synthetic s.r.o.",
      amount: "125000.5",
      currency: "CZK",
    });
  });

  it("lists a legacy case's single amount as its one claim item", () => {
    expect(caseCard(legacy).items).toEqual([
      { label: "Faktura 2026-014", principal: "125000.5", currency: "CZK", dueDate: new Date("2026-06-29T00:00:00Z") },
    ]);
  });

  it("lists a legacy draft without an amount as no items", () => {
    expect(caseCard({ ...legacy, amount: new Prisma.Decimal("0.00") }).items).toEqual([]);
  });

  it("uses the collection status column once the case is no longer legacy", () => {
    const manual = { ...legacy, origin: "MANUAL" as const, manageStage: "ACTIVE" as const, collectionStatus: null };
    expect(caseCard(manual).overview.collectionStatus).toBeNull();
  });

  it("lists generated documents and evidence oldest first, without storage keys", () => {
    const card = caseCard(legacy);
    expect(card.documents).toEqual([
      { id: "g1", source: "generated", name: "MANDATE", createdAt: new Date("2026-07-01T11:00:00Z") },
      { id: "e1", source: "evidence", name: "faktura.pdf", kind: "invoice", createdAt: new Date("2026-07-02T10:00:00Z") },
    ]);
    expect(JSON.stringify(card)).not.toContain("secret-key");
    expect(JSON.stringify(card)).not.toContain("docs/g1.pdf");
  });

  it("lists uploaded document versions with their type and number among the documents", () => {
    const card = caseCard({ ...legacy, versions: [{ id: "v1", docType: "contract", version: 2, createdAt: new Date("2026-07-01T12:00:00Z") }] });
    expect(card.documents.map((d) => d.id)).toEqual(["g1", "v1", "e1"]);
    expect(card.documents[1]).toEqual({ id: "v1", source: "version", name: "contract", version: 2, createdAt: new Date("2026-07-01T12:00:00Z") });
  });

  it("lists payments and history as recorded", () => {
    const card = caseCard(legacy);
    expect(card.payments).toEqual([
      { id: "p1", amount: "1000", currency: "CZK", method: "bank", status: "RECEIVED", receivedAt: new Date("2026-08-01T00:00:00Z") },
    ]);
    expect(card.history).toEqual([
      { id: "ev1", type: "state_change", fromState: "DRAFT", toState: "PENDING_SIGNATURE", createdAt: new Date("2026-07-01T10:05:00Z") },
    ]);
  });
});
