-- CreateEnum
CREATE TYPE "CaseOrigin" AS ENUM ('MANUAL', 'PURCHASED', 'LEGACY');

-- CreateEnum
CREATE TYPE "ManageStage" AS ENUM ('DRAFT', 'ACTIVE', 'REMINDED', 'PRESUIT_DRAFTED', 'PRESUIT_SENT', 'LAWSUIT_DRAFTED', 'WITH_ATTORNEY', 'PAID', 'WRITTEN_OFF', 'SOLD', 'LEGACY');

-- CreateEnum
CREATE TYPE "DisputeState" AS ENUM ('NONE', 'DISPUTED', 'RESUMED');

-- CreateEnum
CREATE TYPE "DebtorKind" AS ENUM ('BUSINESS', 'CONSUMER');

-- CreateEnum
CREATE TYPE "CaseRightKind" AS ENUM ('OWNER', 'AGENCY_MANDATE', 'ARCHIVE_READONLY', 'ATTORNEY');

-- AlterTable
ALTER TABLE "Case" ADD COLUMN     "activeDealId" TEXT,
ADD COLUMN     "collectionStatus" "CaseStatus",
ADD COLUMN     "debtorKind" "DebtorKind" NOT NULL DEFAULT 'BUSINESS',
ADD COLUMN     "disputeState" "DisputeState" NOT NULL DEFAULT 'NONE',
ADD COLUMN     "manageStage" "ManageStage" NOT NULL DEFAULT 'DRAFT',
ADD COLUMN     "origin" "CaseOrigin" NOT NULL DEFAULT 'MANUAL';

-- CreateTable
CREATE TABLE "CaseRight" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "kind" "CaseRightKind" NOT NULL,
    "sourceDealId" TEXT,
    "sourceLegalOrderId" TEXT,
    "grantedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "CaseRight_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "CaseRight_caseId_idx" ON "CaseRight"("caseId");

-- CreateIndex
CREATE INDEX "CaseRight_orgId_idx" ON "CaseRight"("orgId");

-- CreateIndex
CREATE UNIQUE INDEX "Case_activeDealId_key" ON "Case"("activeDealId");

-- AddForeignKey
ALTER TABLE "CaseRight" ADD CONSTRAINT "CaseRight_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CaseRight" ADD CONSTRAINT "CaseRight_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Backfill (A07): every case that exists today is a legacy case. No other data changes.
UPDATE "Case"
SET "origin" = 'LEGACY',
    "manageStage" = 'LEGACY',
    "collectionStatus" = "status",
    "debtorKind" = CASE d."type" WHEN 'INDIVIDUAL' THEN 'CONSUMER'::"DebtorKind" ELSE 'BUSINESS'::"DebtorKind" END
FROM "Debtor" d
WHERE d."id" = "Case"."debtorId";

-- The owning org of every case gets its OWNER right.
INSERT INTO "CaseRight" ("id", "caseId", "orgId", "kind")
SELECT gen_random_uuid()::text, c."id", c."creditorOrgId", 'OWNER'
FROM "Case" c;
