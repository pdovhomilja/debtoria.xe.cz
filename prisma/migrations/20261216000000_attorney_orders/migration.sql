-- CreateEnum
CREATE TYPE "AttorneyStatus" AS ENUM ('PENDING', 'VERIFIED', 'REJECTED');

-- CreateEnum
CREATE TYPE "LegalOrderScope" AS ENUM ('REVIEW_PRESUIT', 'REVIEW_LAWSUIT');

-- CreateEnum
CREATE TYPE "LegalOrderStatus" AS ENUM ('REQUESTED', 'ACCEPTED', 'DECLINED', 'NEEDS_INFO', 'ISSUED', 'CLOSED');

-- AlterEnum
ALTER TYPE "UserRole" ADD VALUE 'ATTORNEY';

-- CreateTable
CREATE TABLE "AttorneyProfile" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "cakNumber" TEXT NOT NULL,
    "firmName" TEXT NOT NULL,
    "status" "AttorneyStatus" NOT NULL DEFAULT 'PENDING',
    "verifiedById" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttorneyProfile_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LegalOrder" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "clientOrgId" TEXT NOT NULL,
    "attorneyUserId" TEXT NOT NULL,
    "scope" "LegalOrderScope" NOT NULL,
    "status" "LegalOrderStatus" NOT NULL DEFAULT 'REQUESTED',
    "sharedDocVersionIds" TEXT[],
    "conflictDeclaredAt" TIMESTAMP(3),
    "attorneyPriceNote" TEXT,
    "infoRequest" TEXT,
    "infoReply" TEXT,
    "issuedDocVersionId" TEXT,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "LegalOrder_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AttorneyProfile_userId_key" ON "AttorneyProfile"("userId");

-- CreateIndex
CREATE INDEX "LegalOrder_caseId_idx" ON "LegalOrder"("caseId");

-- CreateIndex
CREATE INDEX "LegalOrder_attorneyUserId_idx" ON "LegalOrder"("attorneyUserId");

-- AddForeignKey
ALTER TABLE "AttorneyProfile" ADD CONSTRAINT "AttorneyProfile_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LegalOrder" ADD CONSTRAINT "LegalOrder_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "LegalOrder" ADD CONSTRAINT "LegalOrder_attorneyUserId_fkey" FOREIGN KEY ("attorneyUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

