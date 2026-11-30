import type {
  CaseOrigin,
  CaseStatus,
  DebtorKind,
  DebtorType,
  DisputeState,
  DocumentOrigin,
  DocumentType,
  DocumentVisibility,
  ManageStage,
  PaymentStatus,
  Prisma,
} from "@prisma/client";

// What the card loads from the database; storage keys are read only so the projection can drop them.
export type CaseCardRow = {
  id: string;
  reference: string;
  origin: CaseOrigin;
  manageStage: ManageStage;
  status: CaseStatus;
  collectionStatus: CaseStatus | null;
  disputeState: DisputeState;
  debtorKind: DebtorKind;
  amount: Prisma.Decimal;
  currency: string;
  dueDate: Date | null;
  description: string | null;
  createdAt: Date;
  debtor: { name: string; type: DebtorType };
  evidence: { id: string; kind: string; fileName: string; objectKey: string; createdAt: Date }[];
  documents: { id: string; type: DocumentType; objectKey: string; createdAt: Date }[];
  versions: {
    id: string;
    docType: string;
    version: number;
    createdAt: Date;
    visibility: DocumentVisibility;
    origin: DocumentOrigin;
    reviewedAt: Date | null;
    supersededAt: Date | null;
  }[];
  payments: {
    id: string;
    amount: Prisma.Decimal;
    currency: string;
    method: string;
    status: PaymentStatus;
    receivedAt: Date | null;
    externalRef: string | null;
  }[];
  events: { id: string; type: string; fromState: CaseStatus | null; toState: CaseStatus | null; createdAt: Date }[];
  claimItems: {
    id: string;
    sourceId: string;
    principal: Prisma.Decimal;
    currency: string;
    issueDate: Date | null;
    dueDate: Date;
    description: string | null;
    confirmedAt: Date | null;
  }[];
};

// id and sourceId (invoice number) are null for the single amount of a legacy case.
export type CaseCardItem = {
  id: string | null;
  sourceId: string | null;
  label: string | null;
  principal: string;
  currency: string;
  issueDate: Date | null;
  dueDate: Date | null;
  confirmed: boolean;
};

export type CaseCardDocument =
  | { id: string; source: "generated"; name: DocumentType; createdAt: Date }
  | { id: string; source: "evidence"; name: string; kind: string; createdAt: Date }
  | { id: string; source: "version"; name: string; version: number; share: VersionShare; issued: boolean; createdAt: Date };

// ORIGINAL = an owner-only version (the source of a redacted copy); the rest are flattened copies
// (A14) by support's decision. null = anything else (e.g. a generated assessment sheet).
export type VersionShare = "ORIGINAL" | "PENDING" | "APPROVED" | "REJECTED" | null;

function versionShare(v: CaseCardRow["versions"][number]): VersionShare {
  if (v.visibility === "OWNER_ONLY") return "ORIGINAL";
  if (v.origin !== "REDACTED_FLATTENED") return null;
  return v.supersededAt ? "REJECTED" : v.reviewedAt ? "APPROVED" : "PENDING";
}

export type CaseCard = {
  overview: {
    id: string;
    reference: string;
    origin: CaseOrigin;
    manageStage: ManageStage;
    collectionStatus: CaseStatus | null;
    disputeState: DisputeState;
    debtorKind: DebtorKind;
    debtorName: string;
    amount: string;
    currency: string;
    dueDate: Date | null;
    createdAt: Date;
  };
  items: CaseCardItem[];
  documents: CaseCardDocument[];
  payments: {
    id: string;
    amount: string;
    currency: string;
    method: string;
    status: PaymentStatus;
    receivedAt: Date | null;
    externalRef: string | null;
  }[];
  history: CaseCardRow["events"];
};

// The tabs of the case card (Přehled · Položky · Dokumenty · Platby · Historie) from one case row.
// A legacy case has no claim items yet: its single amount is shown as one item, and its collection
// status is the old `status`, which the legacy flow still moves.
export function caseCard(row: CaseCardRow): CaseCard {
  const legacy = row.origin === "LEGACY";
  return {
    overview: {
      id: row.id,
      reference: row.reference,
      origin: row.origin,
      manageStage: row.manageStage,
      collectionStatus: legacy ? row.status : row.collectionStatus,
      disputeState: row.disputeState,
      debtorKind: row.debtorKind,
      debtorName: row.debtor.name,
      amount: row.amount.toString(),
      currency: row.currency,
      dueDate: row.dueDate,
      createdAt: row.createdAt,
    },
    items: legacy
      ? row.amount.isZero()
        ? []
        : [{ id: null, sourceId: null, label: row.description, principal: row.amount.toString(), currency: row.currency, issueDate: null, dueDate: row.dueDate, confirmed: true }]
      : row.claimItems.map((i) => ({
          id: i.id,
          sourceId: i.sourceId,
          label: i.description,
          principal: i.principal.toString(),
          currency: i.currency,
          issueDate: i.issueDate,
          dueDate: i.dueDate,
          confirmed: i.confirmedAt !== null,
        })),
    documents: [
      ...row.documents.map((d): CaseCardDocument => ({ id: d.id, source: "generated", name: d.type, createdAt: d.createdAt })),
      ...row.versions.map(
        (v): CaseCardDocument => ({ id: v.id, source: "version", name: v.docType, version: v.version, share: versionShare(v), issued: v.origin === "ISSUED_BY_ATTORNEY", createdAt: v.createdAt }),
      ),
      ...row.evidence.map(
        (e): CaseCardDocument => ({ id: e.id, source: "evidence", name: e.fileName, kind: e.kind, createdAt: e.createdAt }),
      ),
    ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()),
    payments: row.payments.map((p) => ({
      id: p.id,
      amount: p.amount.toString(),
      currency: p.currency,
      method: p.method,
      status: p.status,
      receivedAt: p.receivedAt,
      externalRef: p.externalRef,
    })),
    history: row.events.map((e) => ({ id: e.id, type: e.type, fromState: e.fromState, toState: e.toState, createdAt: e.createdAt })),
  };
}
