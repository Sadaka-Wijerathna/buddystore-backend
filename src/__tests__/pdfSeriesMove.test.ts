import request from 'supertest';
import app from '../app';
import prisma from '../lib/prisma';
import { MockPrisma } from './__mocks__/prisma';
import { fakeAdmin, adminToken } from './helpers/auth.helper';

const db = prisma as unknown as MockPrisma;
const auth = () => ({ Authorization: `Bearer ${adminToken()}` });

const updatedRow = {
  id: 's1', slug: 'spy_games', title: 'Spy Games', keywords: null, bannerUrl: null,
  subcategoryId: null, categoryId: 'cat-en', subcategory: null, category: { title: 'English Comics', slug: 'english_comics' },
  updatedAt: new Date(), _count: { pdfs: 5 },
};

describe('Moving a PDF series to another category', () => {
  beforeEach(() => {
    db.user.findUnique.mockResolvedValue(fakeAdmin as never);
    db.pdfSeries.update.mockResolvedValue({} as never);
    db.pdfSeries.findUniqueOrThrow.mockResolvedValue(updatedRow as never);
  });

  it('moves a series straight into a category and clears its subcategory', async () => {
    db.pdfCategory.findUnique.mockResolvedValue({ id: 'cat-en' } as never);
    const res = await request(app).patch('/api/v1/admin/pdf-series/s1').set(auth()).send({ categoryId: 'cat-en' });
    expect(res.status).toBe(200);
    expect(db.pdfSeries.update).toHaveBeenCalledWith({ where: { id: 's1' }, data: { categoryId: 'cat-en', subcategoryId: null } });
    expect(res.body.data).toMatchObject({ categoryId: 'cat-en', category: { slug: 'english_comics' } });
  });

  it('moves a series into a subcategory and clears its direct category', async () => {
    db.pdfSubCategory.findUnique.mockResolvedValue({ id: 'sub-1' } as never);
    const res = await request(app).patch('/api/v1/admin/pdf-series/s1').set(auth()).send({ subcategoryId: 'sub-1' });
    expect(res.status).toBe(200);
    expect(db.pdfSeries.update).toHaveBeenCalledWith({ where: { id: 's1' }, data: { subcategoryId: 'sub-1', categoryId: null } });
  });

  it('refuses a category that does not exist, without changing anything', async () => {
    db.pdfCategory.findUnique.mockResolvedValue(null as never);
    const res = await request(app).patch('/api/v1/admin/pdf-series/s1').set(auth()).send({ categoryId: 'nope' });
    expect(res.status).toBe(404);
    expect(db.pdfSeries.update).not.toHaveBeenCalled();
  });

  it('refuses both a category and a subcategory at once', async () => {
    const res = await request(app).patch('/api/v1/admin/pdf-series/s1').set(auth()).send({ categoryId: 'a', subcategoryId: 'b' });
    expect(res.status).toBe(400);
    expect(db.pdfSeries.update).not.toHaveBeenCalled();
  });

  it('a plain rename still works and does not move the series', async () => {
    const res = await request(app).patch('/api/v1/admin/pdf-series/s1').set(auth()).send({ title: 'Spy Games 2' });
    expect(res.status).toBe(200);
    expect(db.pdfSeries.update).toHaveBeenCalledWith({ where: { id: 's1' }, data: { title: 'Spy Games 2' } });
  });
});
