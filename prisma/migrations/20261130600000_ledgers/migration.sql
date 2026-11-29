-- CreateEnum
CREATE TYPE "DealType" AS ENUM ('COLLECT', 'SELL');

-- CreateEnum
CREATE TYPE "OrderKind" AS ENUM ('ONE_OFF_DOCUMENT', 'PACKAGE', 'LISTING_AD');

-- CreateEnum
CREATE TYPE "FeeChargeKind" AS ENUM ('TRANSACTION', 'ONE_OFF_DOCUMENT', 'PACKAGE', 'LISTING_AD', 'SUBSCRIPTION');

-- CreateTable
CREATE TABLE "Plan" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "monthlyCaseLimit" INTEGER,
    "priceMonthly" DECIMAL(14,2),
    "priceYearly" DECIMAL(14,2),
    "currency" TEXT NOT NULL DEFAULT 'CZK',
    "vatPct" DECIMAL(5,2) NOT NULL,
    "trialDays" INTEGER NOT NULL,
    "includedDocTypes" TEXT[],
    "environment" "AppEnvironment" NOT NULL,
    "status" "ConfigStatus" NOT NULL DEFAULT 'TEST',
    "stripePriceIds" JSONB,

    CONSTRAINT "Plan_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FeeSchedule" (
    "id" TEXT NOT NULL,
    "dealType" "DealType" NOT NULL,
    "version" INTEGER NOT NULL,
    "environment" "AppEnvironment" NOT NULL,
    "status" "ConfigStatus" NOT NULL DEFAULT 'TEST',
    "payers" JSONB NOT NULL,
    "vatPct" DECIMAL(5,2) NOT NULL,
    "dueDays" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FeeSchedule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Order" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "kind" "OrderKind" NOT NULL,
    "ref" TEXT NOT NULL,
    "priceSnapshot" JSONB NOT NULL,
    "confirmedById" TEXT NOT NULL,
    "confirmedAt" TIMESTAMP(3) NOT NULL,
    "idempotencyKey" TEXT NOT NULL,

    CONSTRAINT "Order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FeeCharge" (
    "id" TEXT NOT NULL,
    "kind" "FeeChargeKind" NOT NULL,
    "dealId" TEXT,
    "orderId" TEXT,
    "payerOrgId" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "vatPct" DECIMAL(5,2) NOT NULL,
    "feeScheduleVersionId" TEXT,
    "invoiceRef" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FeeCharge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FeePayment" (
    "id" TEXT NOT NULL,
    "feeChargeId" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "providerEventId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FeePayment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PurchasePriceRecord" (
    "id" TEXT NOT NULL,
    "dealId" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "currency" TEXT NOT NULL,
    "sellerConfirmedAt" TIMESTAMP(3),
    "buyerConfirmedAt" TIMESTAMP(3),
    "evidenceDocVersionId" TEXT,

    CONSTRAINT "PurchasePriceRecord_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "FeeCorrection" (
    "id" TEXT NOT NULL,
    "feeChargeId" TEXT NOT NULL,
    "amount" DECIMAL(14,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "byUserId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FeeCorrection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PackageBalance" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "packageCode" TEXT NOT NULL,
    "unitsTotal" INTEGER NOT NULL,
    "validUntil" TIMESTAMP(3) NOT NULL,
    "orderId" TEXT NOT NULL,

    CONSTRAINT "PackageBalance_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PackageUsage" (
    "id" TEXT NOT NULL,
    "packageBalanceId" TEXT NOT NULL,
    "dispatchId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PackageUsage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProviderEvent" (
    "provider" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderEvent_pkey" PRIMARY KEY ("provider","eventId")
);

-- CreateIndex
CREATE UNIQUE INDEX "Plan_code_environment_key" ON "Plan"("code", "environment");

-- CreateIndex
CREATE UNIQUE INDEX "FeeSchedule_dealType_version_environment_key" ON "FeeSchedule"("dealType", "version", "environment");

-- CreateIndex
CREATE UNIQUE INDEX "Order_idempotencyKey_key" ON "Order"("idempotencyKey");

-- CreateIndex
CREATE INDEX "Order_orgId_idx" ON "Order"("orgId");

-- CreateIndex
CREATE UNIQUE INDEX "FeeCharge_orderId_key" ON "FeeCharge"("orderId");

-- CreateIndex
CREATE INDEX "FeeCharge_payerOrgId_idx" ON "FeeCharge"("payerOrgId");

-- CreateIndex
CREATE UNIQUE INDEX "FeeCharge_dealId_payerOrgId_key" ON "FeeCharge"("dealId", "payerOrgId");

-- CreateIndex
CREATE UNIQUE INDEX "FeePayment_providerEventId_key" ON "FeePayment"("providerEventId");

-- CreateIndex
CREATE INDEX "FeePayment_feeChargeId_idx" ON "FeePayment"("feeChargeId");

-- CreateIndex
CREATE UNIQUE INDEX "PurchasePriceRecord_dealId_key" ON "PurchasePriceRecord"("dealId");

-- CreateIndex
CREATE UNIQUE INDEX "FeeCorrection_idempotencyKey_key" ON "FeeCorrection"("idempotencyKey");

-- CreateIndex
CREATE INDEX "FeeCorrection_feeChargeId_idx" ON "FeeCorrection"("feeChargeId");

-- CreateIndex
CREATE UNIQUE INDEX "PackageBalance_orderId_key" ON "PackageBalance"("orderId");

-- CreateIndex
CREATE INDEX "PackageBalance_orgId_idx" ON "PackageBalance"("orgId");

-- CreateIndex
CREATE UNIQUE INDEX "PackageUsage_dispatchId_key" ON "PackageUsage"("dispatchId");

-- CreateIndex
CREATE INDEX "PackageUsage_packageBalanceId_idx" ON "PackageUsage"("packageBalanceId");

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Order" ADD CONSTRAINT "Order_confirmedById_fkey" FOREIGN KEY ("confirmedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeeCharge" ADD CONSTRAINT "FeeCharge_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeeCharge" ADD CONSTRAINT "FeeCharge_payerOrgId_fkey" FOREIGN KEY ("payerOrgId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeeCharge" ADD CONSTRAINT "FeeCharge_feeScheduleVersionId_fkey" FOREIGN KEY ("feeScheduleVersionId") REFERENCES "FeeSchedule"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeePayment" ADD CONSTRAINT "FeePayment_feeChargeId_fkey" FOREIGN KEY ("feeChargeId") REFERENCES "FeeCharge"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchasePriceRecord" ADD CONSTRAINT "PurchasePriceRecord_evidenceDocVersionId_fkey" FOREIGN KEY ("evidenceDocVersionId") REFERENCES "DocumentVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeeCorrection" ADD CONSTRAINT "FeeCorrection_feeChargeId_fkey" FOREIGN KEY ("feeChargeId") REFERENCES "FeeCharge"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FeeCorrection" ADD CONSTRAINT "FeeCorrection_byUserId_fkey" FOREIGN KEY ("byUserId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PackageBalance" ADD CONSTRAINT "PackageBalance_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PackageBalance" ADD CONSTRAINT "PackageBalance_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PackageUsage" ADD CONSTRAINT "PackageUsage_packageBalanceId_fkey" FOREIGN KEY ("packageBalanceId") REFERENCES "PackageBalance"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Ledger rows are append-only (v1 spec §5): any UPDATE or DELETE raises.
-- TRUNCATE is not a row operation and stays possible (test harness).
CREATE FUNCTION "ledger_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % refused', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "FeeCharge_append_only" BEFORE UPDATE OR DELETE ON "FeeCharge"
FOR EACH ROW EXECUTE FUNCTION "ledger_append_only"();
CREATE TRIGGER "FeePayment_append_only" BEFORE UPDATE OR DELETE ON "FeePayment"
FOR EACH ROW EXECUTE FUNCTION "ledger_append_only"();
CREATE TRIGGER "FeeCorrection_append_only" BEFORE UPDATE OR DELETE ON "FeeCorrection"
FOR EACH ROW EXECUTE FUNCTION "ledger_append_only"();

-- PurchasePriceRecord: never deleted, the price never changes; each side's confirmation is set once.
CREATE FUNCTION "purchase_price_append_only"() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE'
     OR NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."dealId" IS DISTINCT FROM OLD."dealId"
     OR NEW."amount" IS DISTINCT FROM OLD."amount"
     OR NEW."currency" IS DISTINCT FROM OLD."currency"
     OR (OLD."sellerConfirmedAt" IS NOT NULL AND NEW."sellerConfirmedAt" IS DISTINCT FROM OLD."sellerConfirmedAt")
     OR (OLD."buyerConfirmedAt" IS NOT NULL AND NEW."buyerConfirmedAt" IS DISTINCT FROM OLD."buyerConfirmedAt")
     OR (OLD."evidenceDocVersionId" IS NOT NULL AND NEW."evidenceDocVersionId" IS DISTINCT FROM OLD."evidenceDocVersionId")
  THEN
    RAISE EXCEPTION 'PurchasePriceRecord is append-only: % refused', TG_OP;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "PurchasePriceRecord_append_only" BEFORE UPDATE OR DELETE ON "PurchasePriceRecord"
FOR EACH ROW EXECUTE FUNCTION "purchase_price_append_only"();
