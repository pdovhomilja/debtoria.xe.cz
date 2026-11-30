-- CreateEnum
CREATE TYPE "HandoverStatus" AS ENUM ('PENDING', 'BLOCKED', 'DONE');

-- CreateTable
CREATE TABLE "Handover" (
    "id" TEXT NOT NULL,
    "dealId" TEXT NOT NULL,
    "steps" JSONB NOT NULL,
    "status" "HandoverStatus" NOT NULL DEFAULT 'PENDING',
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Handover_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "HandoverPackage" (
    "id" TEXT NOT NULL,
    "dealId" TEXT NOT NULL,
    "docVersionIds" TEXT[],
    "fields" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "HandoverPackage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Handover_dealId_key" ON "Handover"("dealId");

-- CreateIndex
CREATE UNIQUE INDEX "HandoverPackage_dealId_key" ON "HandoverPackage"("dealId");

-- AddForeignKey
ALTER TABLE "Handover" ADD CONSTRAINT "Handover_dealId_fkey" FOREIGN KEY ("dealId") REFERENCES "Deal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- D2 (spec §9): what U3 needs. TEST rows: production refuses them until Pavel approves.
INSERT INTO "Config" ("id", "key", "environment", "status", "value", "updatedAt") VALUES
  (gen_random_uuid()::text, 'd2', 'sandbox', 'TEST', '{"bindingMoment": "SECOND_APPROVAL", "feePaidBeforeU3": false, "purchasePriceBeforeU3": true, "contractSignature": "SANDBOX_QES", "completionVerifiedBy": "SUPPORT"}', now()),
  (gen_random_uuid()::text, 'd2', 'production', 'TEST', '{"bindingMoment": "SECOND_APPROVAL", "feePaidBeforeU3": false, "purchasePriceBeforeU3": true, "contractSignature": "SANDBOX_QES", "completionVerifiedBy": "SUPPORT"}', now())
ON CONFLICT ("key", "environment") DO NOTHING;
