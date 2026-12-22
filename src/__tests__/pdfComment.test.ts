import request from 'supertest';
import app from '../app';
import prisma from '../lib/prisma';
import { MockPrisma } from './__mocks__/prisma';
import { fakeUser, fakeAdmin, userToken, adminToken, USER_ID, ADMIN_ID } from './helpers/auth.helper';
import { commentColor, cleanCommentBody } from '../controllers/pdfComment.controller';

const db = prisma as unknown as MockPrisma;
const SERIES = { id: 'series-1' };
const OTHER_USER = 'someone-else';

beforeEach(() => {
  db.user.findUnique.mockImplementation(((a: { where: { id?: string } }) =>
    Promise.resolve(a.where.id === ADMIN_ID ? fakeAdmin : fakeUser)) as never);
  db.pdfSeries.findUnique.mockResolvedValue(SERIES as never);
});

const asUser = (r: request.Test) => r.set('Authorization', `Bearer ${userToken()}`);

describe('Series comments', () => {
  it('guests can read but not post', async () => {
    db.pdfComment.findMany.mockResolvedValue([{ id: 'c1', body: 'hi', createdAt: new Date(), userId: USER_ID }] as never);
    db.pdfComment.count.mockResolvedValue(1);
    const res = await request(app).get('/api/v1/public/pdfs/s/comments');
    expect(res.status).toBe(200);
    expect(res.body.data.comments[0]).toMatchObject({ isMine: false, canDelete: false });
    expect(JSON.stringify(res.body)).not.toContain(USER_ID);

    expect((await request(app).post('/api/v1/public/pdfs/s/comments').send({ body: 'x' })).status).toBe(401);
    expect((await request(app).delete('/api/v1/public/pdfs/comments/c1')).status).toBe(401);
  });

  it('lists comments as anonymous — no user ids leave the server', async () => {
    db.pdfComment.findMany.mockResolvedValue([
      { id: 'c1', body: 'mine', createdAt: new Date(), userId: USER_ID, seriesId: SERIES.id, _count: { replies: 3 } },
      { id: 'c2', body: 'theirs', createdAt: new Date(), userId: OTHER_USER, seriesId: SERIES.id, _count: { replies: 0 } },
    ] as never);
    db.pdfComment.count.mockResolvedValue(2);

    const res = await asUser(request(app).get('/api/v1/public/pdfs/s/comments'));

    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toContain(USER_ID);
    expect(JSON.stringify(res.body)).not.toContain(OTHER_USER);
    const [mine, theirs] = res.body.data.comments;
    expect(mine).toMatchObject({ isMine: true, canDelete: true, color: commentColor(SERIES.id, USER_ID), replyCount: 3 });
    expect(theirs).toMatchObject({ isMine: false, canDelete: false });
    expect(res.body.data).toMatchObject({ total: 2, hasMore: false });
  });

  it('colour is stable per person within a series but differs between series', () => {
    expect(commentColor('a', 'u1')).toBe(commentColor('a', 'u1'));
    const colours = new Set(['s1', 's2', 's3', 's4', 's5', 's6'].map((s) => commentColor(s, 'u1')));
    expect(colours.size).toBeGreaterThan(1);
    for (let i = 0; i < 50; i++) expect(commentColor('s', `u${i}`)).toBeLessThan(12);
  });

  it('posts a trimmed comment', async () => {
    db.pdfComment.findMany.mockResolvedValue([]);
    db.pdfComment.create.mockResolvedValue({ id: 'c9', body: 'Nice series', createdAt: new Date(), userId: USER_ID, seriesId: SERIES.id, replyTo: null } as never);

    const res = await asUser(request(app).post('/api/v1/public/pdfs/s/comments')).send({ body: '  Nice series \r\n\r\n\r\n ' });

    expect(res.status).toBe(201);
    expect(db.pdfComment.create.mock.calls[0][0].data).toEqual({ seriesId: SERIES.id, userId: USER_ID, body: 'Nice series', parentId: null, replyToId: null });
    expect(res.body.data).toMatchObject({ isMine: true, canDelete: true });
  });

  it('rejects empty and too-long comments', async () => {
    expect((await asUser(request(app).post('/api/v1/public/pdfs/s/comments')).send({ body: '   ' })).status).toBe(400);
    expect((await asUser(request(app).post('/api/v1/public/pdfs/s/comments')).send({ body: 'x'.repeat(1001) })).status).toBe(400);
    expect(db.pdfComment.create).not.toHaveBeenCalled();
  });

  it('slows down rapid posting and duplicates', async () => {
    db.pdfComment.findMany.mockResolvedValue([{ createdAt: new Date(), body: 'hi', seriesId: SERIES.id }] as never);
    expect((await asUser(request(app).post('/api/v1/public/pdfs/s/comments')).send({ body: 'again' })).status).toBe(429);

    db.pdfComment.findMany.mockResolvedValue([{ createdAt: new Date(Date.now() - 60_000), body: 'hi', seriesId: SERIES.id }] as never);
    expect((await asUser(request(app).post('/api/v1/public/pdfs/s/comments')).send({ body: 'hi' })).status).toBe(400);

    db.pdfComment.findMany.mockResolvedValue(Array.from({ length: 30 }, () => ({ createdAt: new Date(Date.now() - 600_000), body: 'x', seriesId: 'o' })) as never);
    expect((await asUser(request(app).post('/api/v1/public/pdfs/s/comments')).send({ body: 'new' })).status).toBe(429);
    expect(db.pdfComment.create).not.toHaveBeenCalled();
  });

  it('sorts newest or oldest first and pages from the cursor', async () => {
    db.pdfComment.findMany.mockResolvedValue([]);
    db.pdfComment.count.mockResolvedValue(0);
    const t = '2026-12-01T00:00:00.000Z';

    await request(app).get(`/api/v1/public/pdfs/s/comments?cursor=${t}`);
    expect(db.pdfComment.findMany.mock.calls[0][0]).toMatchObject({ orderBy: { createdAt: 'desc' }, where: { parentId: null, createdAt: { lt: new Date(t) } } });

    await request(app).get(`/api/v1/public/pdfs/s/comments?sort=oldest&cursor=${t}`);
    expect(db.pdfComment.findMany.mock.calls[1][0]).toMatchObject({ orderBy: { createdAt: 'asc' }, where: { createdAt: { gt: new Date(t) } } });
  });

  it('unknown series is a 404', async () => {
    db.pdfSeries.findUnique.mockResolvedValue(null);
    expect((await asUser(request(app).get('/api/v1/public/pdfs/nope/comments'))).status).toBe(404);
  });

  it('only the author or an admin can delete', async () => {
    db.pdfComment.findUnique.mockResolvedValue({ userId: OTHER_USER } as never);
    expect((await asUser(request(app).delete('/api/v1/public/pdfs/comments/c2'))).status).toBe(403);
    expect(db.pdfComment.delete).not.toHaveBeenCalled();

    db.pdfComment.findUnique.mockResolvedValue({ userId: USER_ID } as never);
    expect((await asUser(request(app).delete('/api/v1/public/pdfs/comments/c1'))).status).toBe(200);

    db.pdfComment.findUnique.mockResolvedValue({ userId: OTHER_USER } as never);
    const res = await request(app).delete('/api/v1/public/pdfs/comments/c2').set('Authorization', `Bearer ${adminToken()}`);
    expect(res.status).toBe(200);
  });

  it('replying to a comment starts a thread under it', async () => {
    db.pdfComment.findMany.mockResolvedValue([]);
    db.pdfComment.findUnique.mockResolvedValue({ id: 'top', seriesId: SERIES.id, parentId: null } as never);
    db.pdfComment.create.mockResolvedValue({ id: 'r1', body: 'agree', createdAt: new Date(), userId: USER_ID, seriesId: SERIES.id, replyTo: null } as never);

    const res = await asUser(request(app).post('/api/v1/public/pdfs/s/comments')).send({ body: 'agree', replyToId: 'top' });

    expect(res.status).toBe(201);
    expect(db.pdfComment.create.mock.calls[0][0].data).toMatchObject({ parentId: 'top', replyToId: null });
    expect(res.body.data).toMatchObject({ parentId: 'top', isMine: true });
  });

  it('replying to a reply stays in the same thread and shows whom it answers', async () => {
    db.pdfComment.findMany.mockResolvedValue([]);
    db.pdfComment.findUnique.mockResolvedValue({ id: 'r1', seriesId: SERIES.id, parentId: 'top' } as never);
    db.pdfComment.create.mockResolvedValue({
      id: 'r2', body: 'me too', createdAt: new Date(), userId: USER_ID, seriesId: SERIES.id, replyTo: { userId: OTHER_USER },
    } as never);

    const res = await asUser(request(app).post('/api/v1/public/pdfs/s/comments')).send({ body: 'me too', replyToId: 'r1' });

    expect(res.status).toBe(201);
    expect(db.pdfComment.create.mock.calls[0][0].data).toMatchObject({ parentId: 'top', replyToId: 'r1' });
    expect(res.body.data.replyTo).toEqual({ color: commentColor(SERIES.id, OTHER_USER), isMine: false });
    expect(JSON.stringify(res.body)).not.toContain(OTHER_USER);
  });

  it("can't reply to a comment from another series or one that's gone", async () => {
    db.pdfComment.findMany.mockResolvedValue([]);
    db.pdfComment.findUnique.mockResolvedValue({ id: 'x', seriesId: 'other-series', parentId: null } as never);
    expect((await asUser(request(app).post('/api/v1/public/pdfs/s/comments')).send({ body: 'hi', replyToId: 'x' })).status).toBe(404);
    db.pdfComment.findUnique.mockResolvedValue(null);
    expect((await asUser(request(app).post('/api/v1/public/pdfs/s/comments')).send({ body: 'hi', replyToId: 'x' })).status).toBe(404);
    expect(db.pdfComment.create).not.toHaveBeenCalled();
  });

  it('anyone can read a thread, oldest reply first', async () => {
    db.pdfComment.findMany.mockResolvedValue([
      { id: 'r1', body: 'a', createdAt: new Date(), userId: OTHER_USER, seriesId: SERIES.id, replyTo: null },
    ] as never);
    const res = await request(app).get('/api/v1/public/pdfs/comments/top/replies');
    expect(res.status).toBe(200);
    expect(db.pdfComment.findMany.mock.calls[0][0]).toMatchObject({ where: { parentId: 'top' }, orderBy: { createdAt: 'asc' } });
    expect(res.body.data).toMatchObject({ hasMore: false, replies: [{ id: 'r1', isMine: false, canDelete: false }] });
    expect(JSON.stringify(res.body)).not.toContain(OTHER_USER);
  });

  it('deleting a comment reports its replies went too', async () => {
    db.pdfComment.findUnique.mockResolvedValue({ userId: USER_ID, _count: { replies: 4 } } as never);
    const res = await asUser(request(app).delete('/api/v1/public/pdfs/comments/c1'));
    expect(res.body.data).toEqual({ removed: 5 });
  });

  it("shows like counts and your own reaction, but never who reacted", async () => {
    db.pdfComment.findMany.mockResolvedValue([
      { id: 'c1', body: 'x', createdAt: new Date(), userId: OTHER_USER, seriesId: SERIES.id, _count: { replies: 0, likes: 7 }, likes: [{ value: 1 }] },
      { id: 'c2', body: 'y', createdAt: new Date(), userId: OTHER_USER, seriesId: SERIES.id, _count: { replies: 0, likes: 0 }, likes: [{ value: -1 }] },
      { id: 'c3', body: 'z', createdAt: new Date(), userId: USER_ID, seriesId: SERIES.id, _count: { replies: 0, likes: 2 }, likes: [] },
    ] as never);
    db.pdfComment.count.mockResolvedValue(3);
    const res = await asUser(request(app).get('/api/v1/public/pdfs/s/comments'));
    expect(res.body.data.comments.map((c: { likeCount: number; myReaction: string | null }) => [c.likeCount, c.myReaction]))
      .toEqual([[7, 'like'], [0, 'dislike'], [2, null]]);
    expect(JSON.stringify(res.body)).not.toContain(USER_ID);
  });

  it('likes, dislikes and clears a reaction — own comments too, like YouTube', async () => {
    db.pdfComment.findUnique.mockResolvedValue({ id: 'c1' } as never);
    db.pdfCommentLike.count.mockResolvedValue(3);
    const liked = await asUser(request(app).put('/api/v1/public/pdfs/comments/c1/like'));
    expect(liked.status).toBe(200);
    expect(liked.body.data).toEqual({ myReaction: 'like', likeCount: 3 });
    expect(db.pdfCommentLike.upsert).toHaveBeenLastCalledWith(expect.objectContaining({ create: { commentId: 'c1', userId: USER_ID, value: 1 } }));

    db.pdfCommentLike.count.mockResolvedValue(2);
    const disliked = await asUser(request(app).put('/api/v1/public/pdfs/comments/c1/like').send({ reaction: 'dislike' }));
    expect(disliked.body.data).toEqual({ myReaction: 'dislike', likeCount: 2 });
    expect(db.pdfCommentLike.upsert).toHaveBeenLastCalledWith(expect.objectContaining({ update: { value: -1 } }));
    expect(db.pdfCommentLike.count).toHaveBeenLastCalledWith({ where: { commentId: 'c1', value: 1 } });

    const cleared = await asUser(request(app).delete('/api/v1/public/pdfs/comments/c1/like'));
    expect(cleared.body.data).toEqual({ myReaction: null, likeCount: 2 });
    expect(db.pdfCommentLike.deleteMany).toHaveBeenCalledWith({ where: { commentId: 'c1', userId: USER_ID } });
  });

  it("can't react to a deleted comment or as a guest", async () => {
    db.pdfComment.findUnique.mockResolvedValue(null);
    expect((await asUser(request(app).put('/api/v1/public/pdfs/comments/gone/like'))).status).toBe(404);
    expect((await request(app).put('/api/v1/public/pdfs/comments/c1/like')).status).toBe(401);
    expect(db.pdfCommentLike.upsert).not.toHaveBeenCalled();
  });

  it('cleans bodies', () => {
    expect(cleanCommentBody(' a\r\n\r\n\r\n\r\nb ')).toBe('a\n\nb');
    expect(cleanCommentBody(42)).toBe('');
  });
});
