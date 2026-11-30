// Template registry (v1 spec §11, B06): the CS templates, version 1, PLACEHOLDER until an attorney
// approves them. Rows are created once and never overwritten, so a reseed keeps an approval. The render
// code lives in lib/templates (body names the module).
import type { DocumentType, PrismaClient, TemplateKind } from "@prisma/client";
import type { TemplateField } from "../lib/domain/template-fields";

const TEMPLATES: { type: DocumentType; kind: TemplateKind; body: string; requiredFields: TemplateField[] }[] = [
  {
    type: "CLAIM_STATEMENT",
    kind: "STATEMENT",
    body: "lib/templates/claim-statement.ts",
    requiredFields: ["case.reference", "creditor.name", "debtor.name", "debtor.address", "claimItems", "interest"],
  },
  {
    type: "REMINDER",
    kind: "NOTICE",
    body: "lib/templates/reminder.ts",
    requiredFields: ["case.reference", "creditor.name", "debtor.name", "debtor.address", "claimItems", "interest"],
  },
  {
    type: "PRESUIT_DRAFT",
    kind: "WORKING_DRAFT",
    body: "lib/templates/presuit-draft.ts",
    requiredFields: ["case.reference", "creditor.name", "debtor.name", "debtor.address", "claimItems", "interest"],
  },
  {
    type: "LAWSUIT_DRAFT",
    kind: "WORKING_DRAFT",
    body: "lib/templates/lawsuit-draft.ts",
    requiredFields: ["case.reference", "creditor.name", "debtor.name", "debtor.address", "claimItems", "interest"],
  },
  {
    type: "EVIDENCE_LIST",
    kind: "WORKING_DRAFT",
    body: "lib/templates/evidence-list.ts",
    requiredFields: ["case.reference", "claimItems", "interest"],
  },
];

export async function seedDocumentTemplates(db: PrismaClient) {
  for (const t of TEMPLATES) {
    await db.documentTemplate.upsert({
      where: { type_countryCode_language_version: { type: t.type, countryCode: "CZ", language: "CS", version: 1 } },
      create: { ...t, countryCode: "CZ", language: "CS", version: 1, status: "PLACEHOLDER" },
      update: {},
    });
  }
}
