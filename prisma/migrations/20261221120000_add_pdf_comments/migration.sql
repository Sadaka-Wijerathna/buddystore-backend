-- CreateTable
CREATE TABLE "pdf_comments" (
    "id" TEXT NOT NULL,
    "seriesId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pdf_comments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "pdf_comments_seriesId_createdAt_idx" ON "pdf_comments"("seriesId", "createdAt");

-- CreateIndex
CREATE INDEX "pdf_comments_userId_createdAt_idx" ON "pdf_comments"("userId", "createdAt");

-- AddForeignKey
ALTER TABLE "pdf_comments" ADD CONSTRAINT "pdf_comments_seriesId_fkey" FOREIGN KEY ("seriesId") REFERENCES "pdf_series"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pdf_comments" ADD CONSTRAINT "pdf_comments_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
