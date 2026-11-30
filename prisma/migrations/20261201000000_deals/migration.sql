-- CreateEnum
CREATE TYPE "DealStatus" AS ENUM ('NEGOTIATING', 'AWAITING_COUNTERPARTY', 'AGREED', 'HANDING_OVER', 'HANDED_OVER', 'REJECTED', 'WITHDRAWN', 'EXPIRED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "DealSide" AS ENUM ('OWNER', 'COUNTERPARTY');

-- CreateTable
CREATE TABLE "Deal" (
    "id" TEXT NOT NULL,
    "offerId" TEXT NOT NULL,
    "counterpartyOrgId" TEXT NOT NULL,
    "status" "DealStatus" NOT NULL DEFAULT 'NEGOTIATING',
    "currentVersionId" TEXT,
    "agreedVersionId" TEXT,
    "agreedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Deal_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DealVersion" (
    "id" TEXT NOT NULL,
    "dealId" TEXT NOT NULL,
    "n" INTEGER NOT NULL,
    "termsHash" TEXT NOT NULL,
    "terms" JSONB NOT NULL,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DealVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Approval" (
    "id" TEXT NOT NULL,
    "dealVersionId" TEXT NOT NULL,
    "side" "DealSide" NOT NULL,
    "userId" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "identityVerificationId" TEXT NOT NULL,
    "representationId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Approval_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Deal_currentVersionId_key" ON "Deal"("currentVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "Deal_agreedVersionId_key" ON "Deal"("agreedVersionId");

-- CreateIndex
CREATE INDEX "Deal_offerId_counterpartyOrgId_idx" ON "Deal"("offerId", "counterpartyOrgId");

-- CreateIndex
CREATE UNIQUE INDEX "DealVersion_dealId_n_key" ON "DealVersion"("dealId", "n");

-- CreateIndex
CREATE UNIQUE INDEX "Approval_dealVersionId_side_key" ON "Approval"("dealVersionId", "side");

-- AddForeignKey
ALTER TABLE "Deal" ADD CONSTRAINT "Deal_offerId_fkey" FOREIGN KEY ("offerId") REFERENCES "Offer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DealVersion" ADD CONSTRAINT "DealVersion_dealId_fkey" FOREIGN KEY ("dealId") REFERENCES "Deal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Approval" ADD CONSTRAINT "Approval_dealVersionId_fkey" FOREIGN KEY ("dealVersionId") REFERENCES "DealVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- One open deal per channel (offer + counterparty firm); a closed one leaves room for a new deal.
CREATE UNIQUE INDEX "Deal_one_open_per_channel" ON "Deal"("offerId", "counterpartyOrgId")
WHERE "status" NOT IN ('REJECTED', 'WITHDRAWN', 'EXPIRED', 'CANCELLED');

-- Deal versions and approvals are append-only (v1 spec §5, §15): any UPDATE or DELETE raises.
-- Same function as the ledgers (A10); TRUNCATE stays possible for the test harness.
CREATE TRIGGER "DealVersion_append_only" BEFORE UPDATE OR DELETE ON "DealVersion"
FOR EACH ROW EXECUTE FUNCTION "ledger_append_only"();
CREATE TRIGGER "Approval_append_only" BEFORE UPDATE OR DELETE ON "Approval"
FOR EACH ROW EXECUTE FUNCTION "ledger_append_only"();

-- D1 (spec §9): which FeeSchedule version a new deal version uses, per deal type. Version 1 = the
-- seeded default (owner pays the whole fee). TEST rows: production refuses them until Pavel approves.
INSERT INTO "Config" ("id", "key", "environment", "status", "value", "updatedAt") VALUES
  (gen_random_uuid()::text, 'd1', 'sandbox', 'TEST', '{"feeScheduleVersion": {"COLLECT": 1, "SELL": 1}}', now()),
  (gen_random_uuid()::text, 'd1', 'production', 'TEST', '{"feeScheduleVersion": {"COLLECT": 1, "SELL": 1}}', now())
ON CONFLICT ("key", "environment") DO NOTHING;
