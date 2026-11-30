-- D02 (spec §5): Kupuji "hledám" profiles of buyer firms. Additive, no data change.
-- CreateEnum
CREATE TYPE "WantedProfileStatus" AS ENUM ('ACTIVE', 'CLOSED');

-- CreateTable
CREATE TABLE "WantedProfile" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "minAmount" DECIMAL(14,2),
    "maxAmount" DECIMAL(14,2),
    "claimTypes" "DebtorKind"[],
    "status" "WantedProfileStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "WantedProfile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WantedProfile_status_idx" ON "WantedProfile"("status");

-- CreateIndex
CREATE INDEX "WantedProfile_orgId_idx" ON "WantedProfile"("orgId");

-- AddForeignKey
ALTER TABLE "WantedProfile" ADD CONSTRAINT "WantedProfile_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

