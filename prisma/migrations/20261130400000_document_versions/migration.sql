-- CreateEnum
CREATE TYPE "DocumentVisibility" AS ENUM ('OWNER_ONLY', 'SHARED_REDACTED', 'HANDOVER', 'ATTORNEY', 'DEBTOR');

-- CreateEnum
CREATE TYPE "DocumentOrigin" AS ENUM ('GENERATED', 'UPLOADED', 'REDACTED_FLATTENED', 'ISSUED_BY_ATTORNEY');

-- CreateTable
CREATE TABLE "DocumentVersion" (
    "id" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "docType" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "authorUserId" TEXT NOT NULL,
    "authorRole" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "visibility" "DocumentVisibility" NOT NULL,
    "origin" "DocumentOrigin" NOT NULL,
    "templateId" TEXT,
    "inputsSnapshot" JSONB,
    "objectKey" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMP(3),
    "supersededAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DocumentVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ExportLog" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "documentVersionId" TEXT,
    "kind" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ExportLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SupportAccess" (
    "id" TEXT NOT NULL,
    "supportUserId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SupportAccess_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DocumentVersion_caseId_docType_version_key" ON "DocumentVersion"("caseId", "docType", "version");

-- CreateIndex
CREATE INDEX "ExportLog_documentVersionId_idx" ON "ExportLog"("documentVersionId");

-- CreateIndex
CREATE INDEX "SupportAccess_supportUserId_caseId_idx" ON "SupportAccess"("supportUserId", "caseId");

-- AddForeignKey
ALTER TABLE "DocumentVersion" ADD CONSTRAINT "DocumentVersion_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportAccess" ADD CONSTRAINT "SupportAccess_supportUserId_fkey" FOREIGN KEY ("supportUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SupportAccess" ADD CONSTRAINT "SupportAccess_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

