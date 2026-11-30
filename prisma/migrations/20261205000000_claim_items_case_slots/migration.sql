-- CreateTable
CREATE TABLE "ClaimItem" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "ownerOrgId" TEXT NOT NULL,
    "sourceSystem" TEXT NOT NULL DEFAULT 'manual',
    "sourceId" TEXT NOT NULL,
    "principal" DECIMAL(14,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "issueDate" DATE,
    "dueDate" DATE NOT NULL,
    "description" TEXT,
    "evidenceId" TEXT,
    "confirmedById" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ClaimItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CaseSlot" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "consumedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CaseSlot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ClaimItem_caseId_idx" ON "ClaimItem"("caseId");

-- CreateIndex
CREATE UNIQUE INDEX "ClaimItem_ownerOrgId_sourceSystem_sourceId_key" ON "ClaimItem"("ownerOrgId", "sourceSystem", "sourceId");

-- CreateIndex
CREATE UNIQUE INDEX "CaseSlot_caseId_key" ON "CaseSlot"("caseId");

-- CreateIndex
CREATE INDEX "CaseSlot_orgId_period_idx" ON "CaseSlot"("orgId", "period");

-- AddForeignKey
ALTER TABLE "ClaimItem" ADD CONSTRAINT "ClaimItem_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CaseSlot" ADD CONSTRAINT "CaseSlot_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- A used slot stays used (spec §5): no UPDATE or DELETE, same rule as the ledgers.
CREATE TRIGGER "CaseSlot_append_only" BEFORE UPDATE OR DELETE ON "CaseSlot"
FOR EACH ROW EXECUTE FUNCTION "ledger_append_only"();
