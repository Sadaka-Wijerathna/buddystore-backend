-- 1 = like, -1 = dislike
ALTER TABLE "pdf_comment_likes" ADD COLUMN "value" INTEGER NOT NULL DEFAULT 1;
