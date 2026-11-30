-- CreateEnum
CREATE TYPE "DebtorRequestKind" AS ENUM ('INSTALMENTS', 'DISPUTE');

-- AlterTable
ALTER TABLE "Case" ADD COLUMN     "payeeIban" TEXT;

-- CreateTable
CREATE TABLE "PaymentNotice" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PaymentNotice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DebtorRequest" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "kind" "DebtorRequestKind" NOT NULL,
    "instalments" INTEGER,
    "message" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DebtorRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DebtorOtp" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "usedAt" TIMESTAMP(3),
    "grantHash" TEXT,
    "grantUntil" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DebtorOtp_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PaymentNotice_caseId_idx" ON "PaymentNotice"("caseId");

-- CreateIndex
CREATE INDEX "DebtorRequest_caseId_idx" ON "DebtorRequest"("caseId");

-- CreateIndex
CREATE UNIQUE INDEX "DebtorOtp_grantHash_key" ON "DebtorOtp"("grantHash");

-- CreateIndex
CREATE INDEX "DebtorOtp_caseId_idx" ON "DebtorOtp"("caseId");

-- AddForeignKey
ALTER TABLE "PaymentNotice" ADD CONSTRAINT "PaymentNotice_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DebtorRequest" ADD CONSTRAINT "DebtorRequest_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DebtorOtp" ADD CONSTRAINT "DebtorOtp_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

