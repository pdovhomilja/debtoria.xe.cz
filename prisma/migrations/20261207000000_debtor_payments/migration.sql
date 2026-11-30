-- B04: debtor payment ledger. The old code checked externalRef globally before insert, so existing rows
-- hold no duplicate (caseId, externalRef); NULL refs stay allowed.
-- CreateEnum
CREATE TYPE "AllocationMode" AS ENUM ('STATUTORY', 'PRINCIPAL_ONLY');

-- CreateEnum
CREATE TYPE "DebtorPaymentSource" AS ENUM ('CREDITOR_RECORDED', 'AGENCY_RECORDED', 'IMPORT');

-- AlterTable
ALTER TABLE "Case" ADD COLUMN     "allocationMode" "AllocationMode" NOT NULL DEFAULT 'STATUTORY',
ADD COLUMN     "allocationReason" TEXT;

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "source" "DebtorPaymentSource";

-- CreateIndex
CREATE UNIQUE INDEX "Payment_caseId_externalRef_key" ON "Payment"("caseId", "externalRef");
