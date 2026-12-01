-- CreateTable
CREATE TABLE "MandateTermination" (
    "id" TEXT NOT NULL,
    "caseRightId" TEXT NOT NULL,
    "ownerConfirmedById" TEXT,
    "ownerConfirmedAt" TIMESTAMP(3),
    "agencyConfirmedById" TEXT,
    "agencyConfirmedAt" TIMESTAMP(3),
    "decidedById" TEXT,
    "reason" TEXT,
    "settledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MandateTermination_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MandateTermination_caseRightId_key" ON "MandateTermination"("caseRightId");

-- AddForeignKey
ALTER TABLE "MandateTermination" ADD CONSTRAINT "MandateTermination_caseRightId_fkey" FOREIGN KEY ("caseRightId") REFERENCES "CaseRight"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

