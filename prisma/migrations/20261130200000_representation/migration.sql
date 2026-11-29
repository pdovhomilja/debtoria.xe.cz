-- CreateEnum
CREATE TYPE "RepresentationStatus" AS ENUM ('PENDING', 'VERIFIED', 'REJECTED', 'REVOKED');

-- CreateEnum
CREATE TYPE "RepresentationMethod" AS ENUM ('MANUAL_REGISTRY_CHECK');

-- CreateTable
CREATE TABLE "Representation" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "status" "RepresentationStatus" NOT NULL DEFAULT 'PENDING',
    "method" "RepresentationMethod" NOT NULL DEFAULT 'MANUAL_REGISTRY_CHECK',
    "evidenceObjectKey" TEXT,
    "evidenceSha256" TEXT,
    "evidenceMimeType" TEXT,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "checkedById" TEXT,
    "checkedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "reason" TEXT,

    CONSTRAINT "Representation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Representation_status_idx" ON "Representation"("status");

-- CreateIndex
CREATE UNIQUE INDEX "Representation_userId_orgId_key" ON "Representation"("userId", "orgId");

-- AddForeignKey
ALTER TABLE "Representation" ADD CONSTRAINT "Representation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Representation" ADD CONSTRAINT "Representation_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

