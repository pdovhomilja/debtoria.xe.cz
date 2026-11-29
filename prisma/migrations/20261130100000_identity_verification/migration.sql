-- CreateEnum
CREATE TYPE "IdentityStatus" AS ENUM ('NOT_VERIFIED', 'IN_PROGRESS', 'VERIFIED', 'REJECTED', 'SUSPENDED');

-- CreateTable
CREATE TABLE "IdentityVerification" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" "IdentityStatus" NOT NULL DEFAULT 'IN_PROGRESS',
    "provider" TEXT NOT NULL,
    "environment" "AppEnvironment" NOT NULL,
    "stateHash" TEXT NOT NULL,
    "nonceHash" TEXT NOT NULL,
    "subjectRef" TEXT,
    "claims" JSONB,
    "verifiedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "suspendedAt" TIMESTAMP(3),
    "supersededAt" TIMESTAMP(3),
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IdentityVerification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "IdentityVerification_stateHash_key" ON "IdentityVerification"("stateHash");

-- CreateIndex
CREATE INDEX "IdentityVerification_userId_idx" ON "IdentityVerification"("userId");

-- AddForeignKey
ALTER TABLE "IdentityVerification" ADD CONSTRAINT "IdentityVerification_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

