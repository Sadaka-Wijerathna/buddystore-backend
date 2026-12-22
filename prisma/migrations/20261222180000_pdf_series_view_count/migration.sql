-- Series page views, for sorting by Views
ALTER TABLE "pdf_series" ADD COLUMN "viewCount" INTEGER NOT NULL DEFAULT 0;
