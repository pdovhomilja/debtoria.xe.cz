-- CreateEnum
CREATE TYPE "DispatchChannel" AS ENUM ('EMAIL', 'SMS');

-- CreateEnum
CREATE TYPE "DispatchStatus" AS ENUM ('QUEUED', 'ACCEPTED', 'FAILED', 'DELIVERED', 'BOUNCED');

-- CreateTable
CREATE TABLE "Dispatch" (
    "id" TEXT NOT NULL,
    "documentVersionId" TEXT NOT NULL,
    "channel" "DispatchChannel" NOT NULL,
    "recipient" TEXT NOT NULL,
    "contentSha256" TEXT NOT NULL,
    "providerRef" TEXT,
    "status" "DispatchStatus" NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Dispatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OutboxEmail" (
    "id" TEXT NOT NULL,
    "to" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "attachments" JSONB NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OutboxEmail_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Dispatch_idempotencyKey_key" ON "Dispatch"("idempotencyKey");

-- CreateIndex
CREATE INDEX "Dispatch_documentVersionId_idx" ON "Dispatch"("documentVersionId");

-- CreateIndex
CREATE UNIQUE INDEX "OutboxEmail_idempotencyKey_key" ON "OutboxEmail"("idempotencyKey");

-- AddForeignKey
ALTER TABLE "Dispatch" ADD CONSTRAINT "Dispatch_documentVersionId_fkey" FOREIGN KEY ("documentVersionId") REFERENCES "DocumentVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

