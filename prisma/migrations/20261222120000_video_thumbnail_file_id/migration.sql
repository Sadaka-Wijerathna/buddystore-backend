-- Keep the Telegram thumbnail file_id so failed preview uploads can be retried
ALTER TABLE "videos" ADD COLUMN IF NOT EXISTS "thumbnailFileId" TEXT;
