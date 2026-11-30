-- AlterTable
ALTER TABLE "Dispatch" ADD COLUMN     "gdprNoticeId" TEXT;

-- AddForeignKey
ALTER TABLE "Dispatch" ADD CONSTRAINT "Dispatch_gdprNoticeId_fkey" FOREIGN KEY ("gdprNoticeId") REFERENCES "GeneratedDocument"("id") ON DELETE SET NULL ON UPDATE CASCADE;

