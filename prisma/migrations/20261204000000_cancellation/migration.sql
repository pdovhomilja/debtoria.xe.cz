-- CreateEnum
CREATE TYPE "CancellationStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateTable
CREATE TABLE "CancellationRequest" (
    "id" TEXT NOT NULL,
    "dealId" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "requestedByOrgId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "CancellationStatus" NOT NULL DEFAULT 'PENDING',
    "decidedById" TEXT,
    "decisionReason" TEXT,
    "decidedAt" TIMESTAMP(3),
    "idempotencyKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CancellationRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CancellationRequest_idempotencyKey_key" ON "CancellationRequest"("idempotencyKey");

-- CreateIndex
CREATE INDEX "CancellationRequest_dealId_idx" ON "CancellationRequest"("dealId");

-- AddForeignKey
ALTER TABLE "CancellationRequest" ADD CONSTRAINT "CancellationRequest_dealId_fkey" FOREIGN KEY ("dealId") REFERENCES "Deal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- D7 (spec §9): cancellation after AGREED only by support with a reason; no retention (nothing is deleted).
-- TEST rows: production refuses them until Pavel approves.
INSERT INTO "Config" ("id", "key", "environment", "status", "value", "updatedAt") VALUES
  (gen_random_uuid()::text, 'd7', 'sandbox', 'TEST', '{"cancelAfterAgreed": "SUPPORT_WITH_REASON", "retention": null}', now()),
  (gen_random_uuid()::text, 'd7', 'production', 'TEST', '{"cancelAfterAgreed": "SUPPORT_WITH_REASON", "retention": null}', now())
ON CONFLICT ("key", "environment") DO NOTHING;
