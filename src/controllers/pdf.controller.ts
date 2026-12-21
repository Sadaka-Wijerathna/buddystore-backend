import { Request, Response } from 'express';
import https from 'https';
import http from 'http';
import { dispatchNotification } from './notification.controller';
import prisma from '../lib/prisma';
import { AuthRequest } from '../middleware/auth.middleware';
import { uploadBanner, uploadPdf } from '../lib/cloudinary';
import cloudinaryLib from '../lib/cloudinary';
import { isR2Configured, isR2Url, uploadPdfToR2, deleteR2Objects } from '../lib/r2';

/**
 * Extract the Cloudinary public_id (including extension for raw files)
 * from a secure_url like:
 * https://res.cloudinary.com/CLOUD/raw/upload/v123/buddystore/pdfs/....pdf
 */
function extractCloudinaryPublicId(url: string): string {
  const match = url.match(/\/(?:raw|image|video)\/upload\/(?:v\d+\/)?(.+)$/);
  return match ? match[1] : '';
}

/**
 * Destroy one or more Cloudinary assets (best-effort, errors are logged not thrown).
 * resource_type: 'raw' for PDFs, 'image' for banners.
 */
async function destroyCloudinaryAssets(
  urls: (string | null | undefined)[],
  resource_type: 'raw' | 'image'
): Promise<void> {
  const ids = urls
    .filter((u): u is string => !!u)
    .map(extractCloudinaryPublicId)
    .filter(Boolean);
  await Promise.all(
    ids.map((publicId) =>
      cloudinaryLib.uploader
        .destroy(publicId, { resource_type, invalidate: true })
        .catch((err) => console.error('[cloudinary.destroy]', resource_type, publicId, err))
    )
  );
}

/** Store a PDF: Cloudflare R2 when configured, otherwise Cloudinary (legacy fallback). */
async function storePdf(buffer: Buffer, filename: string): Promise<string> {
  return isR2Configured() ? uploadPdfToR2(buffer, filename) : uploadPdf(buffer, filename);
}

/** Delete stored PDF files, wherever each one lives (R2 or Cloudinary). */
async function destroyPdfFiles(urls: (string | null | undefined)[]): Promise<void> {
  const r2 = urls.filter(isR2Url);
  const rest = urls.filter((u) => !isR2Url(u));
  await Promise.all([deleteR2Objects(r2), destroyCloudinaryAssets(rest, 'raw')]);
}

// ═══════════════════════════════════════════════════════════════════════════════
// PUBLIC ENDPOINTS
// ═══════════════════════════════════════════════════════════════════════════════

// GET /api/v1/public/pdf-categories
export const getPublicPdfCategories = async (_req: Request, res: Response): Promise<void> => {
  try {
    const categories = await prisma.pdfCategory.findMany({
      orderBy: { order: 'asc' },
      include: {
        directSeries: { select: { title: true, slug: true } },
        subcategories: {
          orderBy: { order: 'asc' },
          include: { series: { select: { title: true, slug: true } } },
        },
      },
    });
    res.json({ success: true, data: categories });
  } catch (error) {
    console.error('[getPublicPdfCategories]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// GET /api/v1/public/pdf-series/:subcategorySlug
export const getPublicPdfSeries = async (req: Request, res: Response): Promise<void> => {
  try {
    const subcategorySlug = String(req.params.subcategorySlug);
    const subcategory = await prisma.pdfSubCategory.findUnique({
      where: { slug: subcategorySlug },
    });
    if (!subcategory) {
      res.status(404).json({ success: false, message: 'Subcategory not found' });
      return;
    }
    const series = await prisma.pdfSeries.findMany({
      where: { subcategoryId: subcategory.id },
      orderBy: { createdAt: 'asc' },
      include: { _count: { select: { pdfs: true } } },
    });
    res.json({
      success: true,
      data: series.map((s) => ({
        id: s.id,
        slug: s.slug,
        title: s.title,
        keywords: s.keywords,
        bannerUrl: s.bannerUrl,
        pdfCount: s._count.pdfs,
        updatedAt: s.updatedAt,
      })),
    });
  } catch (error) {
    console.error('[getPublicPdfSeries]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// GET /api/v1/public/pdf-series/category/:categorySlug
export const getPublicPdfSeriesByCategory = async (req: Request, res: Response): Promise<void> => {
  try {
    const categorySlug = String(req.params.categorySlug);
    const category = await prisma.pdfCategory.findUnique({
      where: { slug: categorySlug },
    });
    if (!category) {
      res.status(404).json({ success: false, message: 'Category not found' });
      return;
    }
    const series = await prisma.pdfSeries.findMany({
      where: { categoryId: category.id },
      orderBy: { createdAt: 'asc' },
      include: { _count: { select: { pdfs: true } } },
    });
    res.json({
      success: true,
      data: series.map((s) => ({
        id: s.id,
        slug: s.slug,
        title: s.title,
        keywords: s.keywords,
        bannerUrl: s.bannerUrl,
        pdfCount: s._count.pdfs,
        updatedAt: s.updatedAt,
      })),
    });
  } catch (error) {
    console.error('[getPublicPdfSeriesByCategory]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// GET /api/v1/public/pdfs/download/:id
export const downloadFreePdf = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const pdf = await prisma.freePdf.findUnique({ where: { id }, select: { title: true, fileUrl: true } });
    if (!pdf) {
      res.status(404).json({ success: false, message: 'PDF not found' });
      return;
    }

    // RFC 5987 encode the filename so non-ASCII (Sinhala etc.) works in all browsers
    const safeName = `${pdf.title.replace(/"/g, '')}.pdf`;
    const encodedName = encodeURIComponent(safeName).replace(/'/g, '%27').replace(/\(/g, '%28').replace(/\)/g, '%29');

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="download.pdf"; filename*=UTF-8''${encodedName}`
    );
    res.setHeader('Cache-Control', 'no-cache');

    // Build a signed Cloudinary API download URL.
    // private_download_url hits api.cloudinary.com (authenticated),
    // bypassing delivery restrictions / 'Blocked for delivery' on assets.
    const publicId = isR2Url(pdf.fileUrl) ? '' : extractCloudinaryPublicId(pdf.fileUrl);
    let fetchUrl = pdf.fileUrl;

    if (publicId) {
      // Generate a signed CDN delivery URL (sign_url=true adds a signature that
      // bypasses per-asset access restrictions, but still requires account-level
      // raw delivery to be enabled in Cloudinary Settings > Security).
      fetchUrl = cloudinaryLib.url(publicId, {
        resource_type: 'raw',
        type: 'upload',
        sign_url: true,
        secure: true,
      });
    }

    // Stream from the (signed) Cloudinary URL to the client
    const parsedUrl = new URL(fetchUrl);
    const transport = parsedUrl.protocol === 'https:' ? https : http;
    transport.get(fetchUrl, (upstream) => {
      if (upstream.statusCode && upstream.statusCode >= 400) {
        console.error('[downloadFreePdf] upstream status', upstream.statusCode, 'for publicId:', publicId);
        if (!res.headersSent) res.status(502).json({ success: false, message: 'Failed to fetch PDF from storage' });
        return;
      }
      upstream.pipe(res);
    }).on('error', (err) => {
      console.error('[downloadFreePdf] stream error', err);
      if (!res.headersSent) {
        res.status(502).json({ success: false, message: 'Failed to stream PDF' });
      }
    });
  } catch (error) {
    console.error('[downloadFreePdf]', error);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: 'Server error' });
    }
  }
};

// GET /api/v1/public/pdfs/:seriesSlug
export const getPublicPdfs = async (req: Request, res: Response): Promise<void> => {
  try {
    const seriesSlug = String(req.params.seriesSlug);
    const series = await prisma.pdfSeries.findUnique({
      where: { slug: seriesSlug },
      include: { pdfs: { orderBy: { order: 'asc' } } },
    });
    if (!series) {
      res.status(404).json({ success: false, message: 'Series not found' });
      return;
    }
    res.json({
      success: true,
      data: {
        id: series.id,
        slug: series.slug,
        title: series.title,
        keywords: series.keywords,
        bannerUrl: series.bannerUrl,
        pdfs: series.pdfs.map((p) => ({
          id: p.id,
          title: p.title,
          fileUrl: p.fileUrl,
          fileSize: p.fileSize,
          order: p.order,
        })),
      },
    });
  } catch (error) {
    console.error('[getPublicPdfs]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// ADMIN ENDPOINTS — Categories
// ═══════════════════════════════════════════════════════════════════════════════

export const getAdminPdfCategories = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const categories = await prisma.pdfCategory.findMany({
      orderBy: { order: 'asc' },
      include: {
        subcategories: {
          orderBy: { order: 'asc' },
          include: { _count: { select: { series: true } } },
        },
        _count: { select: { subcategories: true } },
      },
    });
    res.json({ success: true, data: categories });
  } catch (error) {
    console.error('[getAdminPdfCategories]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const createPdfCategory = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { slug, title, order } = req.body;
    if (!slug || !title) {
      res.status(400).json({ success: false, message: 'slug and title are required' });
      return;
    }
    const category = await prisma.pdfCategory.create({
      data: { slug, title, order: order ?? 0 },
    });
    res.status(201).json({ success: true, data: category });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      res.status(409).json({ success: false, message: 'A category with this slug already exists' });
      return;
    }
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const updatePdfCategory = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const { slug, title } = req.body;
    if (!slug && !title) {
      res.status(400).json({ success: false, message: 'At least slug or title is required' });
      return;
    }
    const data: { slug?: string; title?: string } = {};
    if (slug)  data.slug  = slug;
    if (title) data.title = title;
    const category = await prisma.pdfCategory.update({ where: { id }, data });
    res.json({ success: true, data: category });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      res.status(409).json({ success: false, message: 'Slug already in use' });
      return;
    }
    console.error('[updatePdfCategory]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const deletePdfCategory = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    if (!id || typeof id !== 'string') {
      res.status(400).json({ success: false, message: 'Invalid category ID' });
      return;
    }
    // Collect all Cloudinary assets under this category before cascade-delete
    // 1) Series via subcategory
    const seriesViaSubcat = await prisma.pdfSeries.findMany({
      where: { subcategory: { category: { id } } },
      include: { pdfs: { select: { fileUrl: true } } },
    });
    // 2) Series directly under category
    const seriesDirect = await prisma.pdfSeries.findMany({
      where: { categoryId: id },
      include: { pdfs: { select: { fileUrl: true } } },
    });
    const allSeries = [...seriesViaSubcat, ...seriesDirect];
    await prisma.pdfCategory.delete({ where: { id } });
    res.json({ success: true, message: 'Category deleted' });
    // Fire-and-forget Cloudinary cleanup
    const banners = allSeries.map((s) => s.bannerUrl);
    const pdfUrls = allSeries.flatMap((s) => s.pdfs.map((p) => p.fileUrl));
    await destroyCloudinaryAssets(banners, 'image');
    await destroyPdfFiles(pdfUrls);
  } catch (error) {
    console.error('[deletePdfCategory]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// ADMIN ENDPOINTS — Subcategories
// ═══════════════════════════════════════════════════════════════════════════════

export const createPdfSubCategory = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { slug, title, categoryId, order } = req.body;
    if (!slug || !title || !categoryId) {
      res.status(400).json({ success: false, message: 'slug, title, and categoryId are required' });
      return;
    }
    const subcategory = await prisma.pdfSubCategory.create({
      data: { slug, title, categoryId, order: order ?? 0 },
    });
    res.status(201).json({ success: true, data: subcategory });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      res.status(409).json({ success: false, message: 'A subcategory with this slug already exists' });
      return;
    }
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const updatePdfSubCategory = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const { slug, title } = req.body;
    if (!slug && !title) {
      res.status(400).json({ success: false, message: 'At least slug or title is required' });
      return;
    }
    const data: { slug?: string; title?: string } = {};
    if (slug)  data.slug  = slug;
    if (title) data.title = title;
    const subcategory = await prisma.pdfSubCategory.update({ where: { id }, data });
    res.json({ success: true, data: subcategory });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      res.status(409).json({ success: false, message: 'Slug already in use' });
      return;
    }
    console.error('[updatePdfSubCategory]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const deletePdfSubCategory = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    if (!id || typeof id !== 'string') {
      res.status(400).json({ success: false, message: 'Invalid subcategory ID' });
      return;
    }
    // Collect all Cloudinary assets under this subcategory before cascade-delete
    const seriesUnder = await prisma.pdfSeries.findMany({
      where: { subcategoryId: id },
      include: { pdfs: { select: { fileUrl: true } } },
    });
    await prisma.pdfSubCategory.delete({ where: { id } });
    res.json({ success: true, message: 'Subcategory deleted' });
    // Fire-and-forget Cloudinary cleanup
    const banners = seriesUnder.map((s) => s.bannerUrl);
    const pdfUrls = seriesUnder.flatMap((s) => s.pdfs.map((p) => p.fileUrl));
    await destroyCloudinaryAssets(banners, 'image');
    await destroyPdfFiles(pdfUrls);
  } catch (error) {
    console.error('[deletePdfSubCategory]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// ADMIN ENDPOINTS — Series
// ═══════════════════════════════════════════════════════════════════════════════

export const getAdminPdfSeries = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const subcategoryId = req.query.subcategoryId ? String(req.query.subcategoryId) : undefined;
    const categoryId    = req.query.categoryId    ? String(req.query.categoryId)    : undefined;
    const where: { subcategoryId?: string; categoryId?: string } = {};
    if (subcategoryId) where.subcategoryId = subcategoryId;
    if (categoryId)    where.categoryId    = categoryId;
    const series = await prisma.pdfSeries.findMany({
      where: Object.keys(where).length ? where : undefined,
      orderBy: { createdAt: 'asc' },
      include: {
        _count: { select: { pdfs: true } },
        subcategory: { select: { title: true, slug: true } },
        category:    { select: { title: true, slug: true } },
      },
    });
    res.json({
      success: true,
      data: series.map((s) => ({
        id: s.id,
        slug: s.slug,
        title: s.title,
        keywords: s.keywords,
        bannerUrl: s.bannerUrl,
        pdfCount: s._count.pdfs,
        subcategoryId: s.subcategoryId,
        categoryId: s.categoryId,
        subcategory: s.subcategory,
        category: s.category,
        updatedAt: s.updatedAt,
      })),
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const createPdfSeries = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { slug, title, keywords, subcategoryId, categoryId } = req.body;
    if (!slug || !title) {
      res.status(400).json({ success: false, message: 'slug and title are required' });
      return;
    }
    if (!subcategoryId && !categoryId) {
      res.status(400).json({ success: false, message: 'Either subcategoryId or categoryId is required' });
      return;
    }
    let bannerUrl: string | null = null;
    if (req.file) {
      const filename = `pdf-series-${slug}-${Date.now()}`;
      bannerUrl = await uploadBanner(req.file.buffer, filename);
    }
    const series = await prisma.pdfSeries.create({
      data: {
        slug, title, keywords, bannerUrl,
        subcategoryId: subcategoryId || null,
        categoryId:    categoryId    || null,
      },
      include: {
        subcategory: { select: { title: true, slug: true } },
        category:    { select: { title: true, slug: true } },
      },
    });

    // Broadcast a new PDF series notification
    await dispatchNotification(
      null,
      'new_pdf',
      `New Series: ${title}`,
      `A new PDF series "${title}" has been released. Read it for free!`
    );

    res.status(201).json({ success: true, data: { ...series, pdfCount: 0 } });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      res.status(409).json({ success: false, message: 'A series with this slug already exists' });
      return;
    }
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const deletePdfSeries = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    if (!id || typeof id !== 'string') {
      res.status(400).json({ success: false, message: 'Invalid series ID' });
      return;
    }
    // Collect Cloudinary assets before cascade-delete
    const series = await prisma.pdfSeries.findUnique({
      where: { id },
      include: { pdfs: { select: { fileUrl: true } } },
    });
    await prisma.pdfSeries.delete({ where: { id } });
    res.json({ success: true, message: 'Series deleted' });
    // Fire-and-forget Cloudinary cleanup
    if (series) {
      await destroyCloudinaryAssets([series.bannerUrl], 'image');
      await destroyPdfFiles(series.pdfs.map((p) => p.fileUrl));
    }
  } catch (error) {
    console.error('[deletePdfSeries]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const updatePdfSeries = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const { slug, title, keywords } = req.body;
    if (!slug && !title && keywords === undefined) {
      res.status(400).json({ success: false, message: 'At least slug, title, or keywords is required' });
      return;
    }
    const data: { slug?: string; title?: string; keywords?: string | null } = {};
    if (slug) data.slug = slug;
    if (title) data.title = title;
    if (keywords !== undefined) data.keywords = keywords;

    await prisma.pdfSeries.update({
      where: { id },
      data
    });

    const series = await prisma.pdfSeries.findUniqueOrThrow({
      where: { id },
      include: {
        _count: { select: { pdfs: true } },
        subcategory: { select: { title: true, slug: true } },
        category: { select: { title: true, slug: true } },
      }
    });

    res.json({
      success: true,
      data: {
        id: series.id,
        slug: series.slug,
        title: series.title,
        keywords: series.keywords,
        bannerUrl: series.bannerUrl,
        pdfCount: series._count.pdfs,
        subcategoryId: series.subcategoryId,
        categoryId: series.categoryId,
        subcategory: series.subcategory,
        category: series.category,
        updatedAt: series.updatedAt,
      }
    });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      res.status(409).json({ success: false, message: 'Slug already in use' });
      return;
    }
    console.error('[updatePdfSeries]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const updatePdfSeriesBanner = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    if (!id || typeof id !== 'string') {
      res.status(400).json({ success: false, message: 'Invalid series ID' });
      return;
    }
    if (!req.file) {
      res.status(400).json({ success: false, message: 'A banner image file is required' });
      return;
    }
    // Get existing banner URL to delete from Cloudinary
    const existing = await prisma.pdfSeries.findUnique({ where: { id }, select: { slug: true, bannerUrl: true } });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Series not found' });
      return;
    }
    // Upload new banner
    const filename = `pdf-series-${existing.slug}-${Date.now()}`;
    const bannerUrl = await uploadBanner(req.file.buffer, filename);
    const updated = await prisma.pdfSeries.update({ where: { id }, data: { bannerUrl } });
    res.json({ success: true, data: { bannerUrl: updated.bannerUrl } });
    // Delete old banner from Cloudinary (fire-and-forget)
    if (existing.bannerUrl) await destroyCloudinaryAssets([existing.bannerUrl], 'image');
  } catch (error) {
    console.error('[updatePdfSeriesBanner]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ═══════════════════════════════════════════════════════════════════════════════
// ADMIN ENDPOINTS — PDFs
// ═══════════════════════════════════════════════════════════════════════════════

export const getAdminPdfs = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const seriesId = req.query.seriesId ? String(req.query.seriesId) : undefined;
    if (!seriesId) {
      res.status(400).json({ success: false, message: 'seriesId is required' });
      return;
    }
    const pdfs = await prisma.freePdf.findMany({
      where: { seriesId },
      orderBy: { order: 'asc' },
    });
    res.json({ success: true, data: pdfs });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const uploadFreePdf = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { seriesId, title, titles } = req.body;
    // titles is a JSON-encoded array for bulk
    const parsedTitles: string[] = titles ? JSON.parse(titles) : [];
    
    // Cast to handle upload.fields or upload.array
    const multerFiles = req.files as { [fieldname: string]: Express.Multer.File[] } | Express.Multer.File[] | undefined;
    
    let allFiles: Express.Multer.File[] = [];
    if (Array.isArray(multerFiles)) {
        allFiles = multerFiles;
    } else if (multerFiles) {
        allFiles = [...(multerFiles['files'] || []), ...(multerFiles['file'] || [])];
    } else if (req.file) {
        allFiles = [req.file];
    }

    if (!seriesId || allFiles.length === 0) {
      res.status(400).json({ success: false, message: 'seriesId and at least one file are required' });
      return;
    }

    // Get current max order to append after
    const last = await prisma.freePdf.findFirst({
      where: { seriesId },
      orderBy: { order: 'desc' },
      select: { order: true },
    });
    let nextOrder = (last?.order ?? -1) + 1;

    const results = [];
    for (let i = 0; i < allFiles.length; i++) {
        const file = allFiles[i];
        if (file.mimetype !== 'application/pdf') continue;

        // Use title from parsedTitles, or the 'title' field (for single), or filename
        const currentTitle = parsedTitles[i] || title || file.originalname.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').trim();

        // Standard direct public_id logic
        // Use only the subfolder part, as 'buddystore/pdfs' is handle by the library
        const safeTitle = currentTitle.toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-').slice(0, 50);
        const filename = `${seriesId}/${safeTitle}_${Date.now()}.pdf`;
        const fileUrl = await storePdf(file.buffer, filename);
        
        const bytes = file.size;
        const fileSize = bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;

        const pdf = await prisma.freePdf.create({
          data: { title: currentTitle, fileUrl, fileSize, seriesId, order: nextOrder++ },
        });
        results.push(pdf);
    }

    res.status(201).json({ 
        success: true, 
        data: results.length === 1 ? results[0] : results 
    });
  } catch (error) {
    console.error('[uploadFreePdf]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const deleteFreePdf = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    if (!id || typeof id !== 'string') {
      res.status(400).json({ success: false, message: 'Invalid PDF ID' });
      return;
    }
    const pdf = await prisma.freePdf.findUnique({ where: { id }, select: { fileUrl: true } });
    await prisma.freePdf.delete({ where: { id } });
    res.json({ success: true, message: 'PDF deleted' });
    // Fire-and-forget Cloudinary cleanup
    if (pdf) await destroyPdfFiles([pdf.fileUrl]);
  } catch (error) {
    console.error('[deleteFreePdf]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
}

export const deleteAllFreePdfsBySeries = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const seriesId = String(req.query.seriesId);
    if (!seriesId || seriesId === "undefined") {
      res.status(400).json({ success: false, message: 'seriesId is required' });
      return;
    }
    const pdfs = await prisma.freePdf.findMany({ where: { seriesId }, select: { fileUrl: true } });
    if (pdfs.length === 0) {
      res.json({ success: true, message: 'No PDFs to delete' });
      return;
    }
    await prisma.freePdf.deleteMany({ where: { seriesId } });
    res.json({ success: true, message: 'All PDFs in series deleted' });
    
    // Fire-and-forget Cloudinary cleanup
    await destroyPdfFiles(pdfs.map(p => p.fileUrl));
  } catch (error) {
    console.error('[deleteAllFreePdfsBySeries]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const reorderFreePdfs = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { updates } = req.body;
    if (!Array.isArray(updates)) {
      res.status(400).json({ success: false, message: 'updates must be an array' });
      return;
    }

    await prisma.$transaction(
      updates.map((update: { id: string; order: number }) =>
        prisma.freePdf.update({
          where: { id: update.id },
          data: { order: update.order },
        })
      )
    );

    res.json({ success: true, message: 'PDFs reordered' });
  } catch (error) {
    console.error('[reorderFreePdfs]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};
