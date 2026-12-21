import multer from 'multer';

// Use memory storage — file is kept in buffer, then uploaded to Cloudinary
const storage = multer.memoryStorage();

const fileFilter = (
  _req: Express.Request,
  file: Express.Multer.File,
  cb: multer.FileFilterCallback
) => {
  const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'];
  if (allowedTypes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error('Only image files (jpg, png, webp, gif) or PDF are allowed for receipts'));
  }
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB max
});

/**
 * PDF uploads go to Cloudflare R2 (no 10 MB Cloudinary cap), so allow larger files.
 * Images still use the default 10 MB `upload` above.
 */
export const pdfUpload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 50 * 1024 * 1024 }, // 50 MB max per file
});

export default upload;
