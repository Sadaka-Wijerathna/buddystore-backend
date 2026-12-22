import request from 'supertest';
import app from '../app';
import prisma from '../lib/prisma';
import { MockPrisma } from './__mocks__/prisma';
import { shouldCountView } from '../controllers/pdf.controller';

const db = prisma as unknown as MockPrisma;

describe('PDF series replies & views', () => {
  it('series lists include reply and view counts', async () => {
    db.pdfSubCategory.findUnique.mockResolvedValue({ id: 'sub1' } as never);
    db.pdfSeries.findMany.mockResolvedValue([
      { id: 's1', slug: 'a', title: 'A', keywords: null, bannerUrl: null, viewCount: 120, updatedAt: new Date(), _count: { pdfs: 4, comments: 9 } },
    ] as never);
    const res = await request(app).get('/api/v1/public/pdf-series/sub');
    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({ pdfCount: 4, replyCount: 9, viewCount: 120 });
  });

  it('opening a series counts a view with raw SQL, so "Updated" time stays put', async () => {
    db.pdfSeries.findUnique.mockResolvedValue({ id: 'series-view-1', slug: 'v', title: 'V', keywords: null, bannerUrl: null, pdfs: [] } as never);
    db.pdfSeries.findMany.mockResolvedValue([] as never);
    db.$executeRaw.mockResolvedValue(1 as never);
    await request(app).get('/api/v1/public/pdfs/v');
    await request(app).get('/api/v1/public/pdfs/v'); // same visitor again: not counted
    expect(db.$executeRaw).toHaveBeenCalledTimes(1);
    expect(db.pdfSeries.update).not.toHaveBeenCalled();
  });

  it('a PDF downloads by default and opens to read with ?inline=1, keeping its name', async () => {
    jest.spyOn(require('https'), 'get').mockImplementation(((_url: string, cb: (r: unknown) => void) => {
      const { PassThrough } = require('stream');
      const upstream = new PassThrough();
      upstream.statusCode = 200;
      setImmediate(() => { cb(upstream); upstream.end('%PDF-1.4 test'); });
      return { on: () => undefined };
    }) as never);
    db.freePdf.findUnique.mockResolvedValue({ title: 'කතාව 01', fileUrl: 'https://pub-x.r2.dev/a.pdf' } as never);

    const dl = await request(app).get('/api/v1/public/pdfs/download/p1');
    expect(dl.headers['content-disposition']).toMatch(/^attachment;/);
    expect(dl.headers['content-disposition']).toContain(encodeURIComponent('කතාව 01.pdf'));

    const read = await request(app).get('/api/v1/public/pdfs/download/p1?inline=1');
    expect(read.headers['content-type']).toBe('application/pdf');
    expect(read.headers['content-disposition']).toMatch(/^inline;/);
    expect(read.headers['content-security-policy']).toBeUndefined();
    jest.restoreAllMocks();
  });

  it('a series page carries its topic and related series for internal links', async () => {
    db.pdfSeries.findUnique.mockResolvedValue({
      id: 's9', slug: 'x', title: 'X', keywords: null, bannerUrl: null, pdfs: [], subcategoryId: 'sub1', categoryId: null,
      updatedAt: new Date('2026-12-01'), createdAt: new Date('2026-11-01'), _count: { comments: 4 },
      subcategory: { slug: 'wife', title: 'Wife', category: { slug: 'stories', title: 'Stories' } }, category: null,
    } as never);
    db.pdfSeries.findMany.mockResolvedValue([{ slug: 'y', title: 'Y', bannerUrl: null }] as never);
    db.$executeRaw.mockResolvedValue(1 as never);
    const res = await request(app).get('/api/v1/public/pdfs/x');
    expect(res.body.data).toMatchObject({
      replyCount: 4,
      topic: { slug: 'wife', title: 'Wife', parent: { slug: 'stories', title: 'Stories' } },
      related: [{ slug: 'y', title: 'Y' }],
    });
    expect(db.pdfSeries.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { not: 's9' }, subcategoryId: 'sub1' } }));
  });

  it('counts a visitor once per series every 30 minutes', () => {
    const t = 1_000_000;
    expect(shouldCountView('ip1', 'x', t)).toBe(true);
    expect(shouldCountView('ip1', 'x', t + 60_000)).toBe(false);
    expect(shouldCountView('ip2', 'x', t + 60_000)).toBe(true);
    expect(shouldCountView('ip1', 'y', t + 60_000)).toBe(true);
    expect(shouldCountView('ip1', 'x', t + 31 * 60_000)).toBe(true);
  });
});
