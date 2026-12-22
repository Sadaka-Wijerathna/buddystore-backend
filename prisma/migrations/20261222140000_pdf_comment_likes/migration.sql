-- CreateTable
CREATE TABLE "pdf_comment_likes" (
    "commentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "pdf_comment_likes_pkey" PRIMARY KEY ("commentId","userId")
);

-- CreateIndex
CREATE INDEX "pdf_comment_likes_userId_idx" ON "pdf_comment_likes"("userId");

-- AddForeignKey
ALTER TABLE "pdf_comment_likes" ADD CONSTRAINT "pdf_comment_likes_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "pdf_comments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pdf_comment_likes" ADD CONSTRAINT "pdf_comment_likes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
