-- CreateEnum
CREATE TYPE "MessageKind" AS ENUM ('STRUCTURED', 'FREE');

-- CreateEnum
CREATE TYPE "ModerationStatus" AS ENUM ('NOT_NEEDED', 'PENDING', 'APPROVED', 'REJECTED');

-- CreateTable
CREATE TABLE "Message" (
    "id" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "authorOrgId" TEXT NOT NULL,
    "authorUserId" TEXT NOT NULL,
    "kind" "MessageKind" NOT NULL,
    "structuredType" TEXT,
    "values" JSONB,
    "body" TEXT,
    "attachmentDocVersionId" TEXT,
    "moderation" "ModerationStatus" NOT NULL,
    "flagged" BOOLEAN NOT NULL DEFAULT false,
    "moderatedById" TEXT,
    "moderatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Message_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AccessGrant" (
    "id" TEXT NOT NULL,
    "offerId" TEXT NOT NULL,
    "granteeOrgId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "scopeDocVersionIds" TEXT[],
    "scopeFields" TEXT[],
    "validUntil" TIMESTAMP(3) NOT NULL,
    "ownerApprovedById" TEXT,
    "ownerApprovedAt" TIMESTAMP(3),
    "granteeAcceptedById" TEXT,
    "granteeAcceptedAt" TIMESTAMP(3),
    "termsVersion" TEXT NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "revokedReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AccessGrant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Message_channelId_createdAt_idx" ON "Message"("channelId", "createdAt");

-- CreateIndex
CREATE INDEX "Message_moderation_flagged_createdAt_idx" ON "Message"("moderation", "flagged", "createdAt");

-- CreateIndex
CREATE INDEX "AccessGrant_offerId_granteeOrgId_idx" ON "AccessGrant"("offerId", "granteeOrgId");

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "Channel"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Message" ADD CONSTRAINT "Message_attachmentDocVersionId_fkey" FOREIGN KEY ("attachmentDocVersionId") REFERENCES "DocumentVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AccessGrant" ADD CONSTRAINT "AccessGrant_offerId_fkey" FOREIGN KEY ("offerId") REFERENCES "Offer"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

