-- CreateEnum
CREATE TYPE "InterestMode" AS ENUM ('NONE', 'STATUTORY', 'CONTRACTUAL');

-- AlterTable
ALTER TABLE "Case" ADD COLUMN     "interestMode" "InterestMode" NOT NULL DEFAULT 'NONE',
ADD COLUMN     "interestRatePct" DECIMAL(5,2),
ADD COLUMN     "interestSource" TEXT,
ADD COLUMN     "recoveryCosts" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "RepoRate" (
    "id" TEXT NOT NULL,
    "validFrom" DATE NOT NULL,
    "ratePct" DECIMAL(5,2) NOT NULL,
    "sourceUrl" TEXT NOT NULL,
    "enteredById" TEXT NOT NULL,
    "enteredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RepoRate_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RepoRate_validFrom_key" ON "RepoRate"("validFrom");

