import { Router } from 'express';
import * as pdfController from '../controllers/pdf.controller';
import { authenticate, requireAdmin } from '../middleware/auth.middleware';
import upload, { pdfUpload } from '../middleware/upload.middleware';

const router = Router();

// ─── Admin routes (auth + admin required) ─────────────────────────────────────
router.use(authenticate, requireAdmin);

// Categories
router.get('/pdf-categories', pdfController.getAdminPdfCategories);
router.post('/pdf-categories', pdfController.createPdfCategory);
router.patch('/pdf-categories/:id', pdfController.updatePdfCategory);
router.delete('/pdf-categories/:id', pdfController.deletePdfCategory);

// Subcategories
router.post('/pdf-subcategories', pdfController.createPdfSubCategory);
router.patch('/pdf-subcategories/:id', pdfController.updatePdfSubCategory);
router.delete('/pdf-subcategories/:id', pdfController.deletePdfSubCategory);

// Series
router.get('/pdf-series', pdfController.getAdminPdfSeries);
router.post('/pdf-series', upload.single('banner'), pdfController.createPdfSeries);
router.patch('/pdf-series/:id', pdfController.updatePdfSeries);
router.patch('/pdf-series/:id/banner', upload.single('banner'), pdfController.updatePdfSeriesBanner);
router.delete('/pdf-series/:id', pdfController.deletePdfSeries);

// PDFs
router.get('/pdfs', pdfController.getAdminPdfs);
router.post('/pdfs', pdfUpload.fields([{ name: 'file', maxCount: 1 }, { name: 'files', maxCount: 50 }]), pdfController.uploadFreePdf);
router.delete('/pdfs/:id', pdfController.deleteFreePdf);
router.delete('/pdfs', pdfController.deleteAllFreePdfsBySeries);
router.patch('/pdfs/reorder', pdfController.reorderFreePdfs);

export default router;
