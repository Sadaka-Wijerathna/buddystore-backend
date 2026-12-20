-- AlterTable
ALTER TABLE "pdf_comments" ADD COLUMN     "parentId" TEXT,
ADD COLUMN     "replyToId" TEXT;

-- CreateIndex
CREATE INDEX "pdf_comments_parentId_createdAt_idx" ON "pdf_comments"("parentId", "createdAt");

-- AddForeignKey
ALTER TABLE "pdf_comments" ADD CONSTRAINT "pdf_comments_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "pdf_comments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pdf_comments" ADD CONSTRAINT "pdf_comments_replyToId_fkey" FOREIGN KEY ("replyToId") REFERENCES "pdf_comments"("id") ON DELETE SET NULL ON UPDATE CASCADE;
