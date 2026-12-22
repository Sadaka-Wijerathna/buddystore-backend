import { Response } from 'express';
import crypto from 'crypto';
import prisma from '../lib/prisma';
import { AuthRequest } from '../middleware/auth.middleware';

// Comments on a PDF series. Everyone appears as "Anonymous"; the only per-person
// signal is an avatar colour derived from (series, user), so the same person keeps
// one colour inside a series but can't be followed across series. User ids never
// leave the server.

export const COMMENT_MAX_LENGTH = 1000;
export const COMMENT_COLORS = 12; // the frontend has a palette of this many colours
const PAGE_SIZE = 20;
const MIN_GAP_MS = 15_000; // one comment per 15 seconds
const HOURLY_LIMIT = 30;

export function commentColor(seriesId: string, userId: string): number {
  return crypto.createHash('sha256').update(`${seriesId}:${userId}`).digest().readUInt32BE(0) % COMMENT_COLORS;
}

/** Trim, normalise line endings, and keep at most one blank line in a row. */
export function cleanCommentBody(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

async function findSeries(slug: string) {
  return prisma.pdfSeries.findUnique({ where: { slug }, select: { id: true } });
}

type Viewer = { id?: string; role?: string } | undefined;
type CommentRow = {
  id: string;
  body: string;
  createdAt: Date;
  userId: string;
  seriesId: string;
  replyTo?: { userId: string } | null;
  _count?: { replies?: number; likes?: number };
  likes?: { value: number }[];
};

/** Fields for a comment row; `withReplies` adds the reply count (top-level comments). */
function commentSelect(viewer: Viewer, withReplies = false) {
  return {
    id: true,
    body: true,
    createdAt: true,
    userId: true,
    seriesId: true,
    replyTo: { select: { userId: true } },
    _count: { select: { likes: { where: { value: 1 } }, ...(withReplies && { replies: true }) } },
    // Only the viewer's own reaction — never who else reacted
    ...(viewer?.id && { likes: { where: { userId: viewer.id }, select: { value: true }, take: 1 } }),
  };
}

type Reaction = 'like' | 'dislike' | null;
const reactionName = (v?: number): Reaction => (v === 1 ? 'like' : v === -1 ? 'dislike' : null);

/** What the browser sees of a comment: never a user id, only colours. */
function toClient(c: CommentRow, viewer: Viewer) {
  const mine = !!viewer?.id && c.userId === viewer.id;
  return {
    id: c.id,
    body: c.body,
    createdAt: c.createdAt,
    color: commentColor(c.seriesId, c.userId),
    isMine: mine,
    canDelete: mine || viewer?.role === 'ADMIN',
    likeCount: c._count?.likes ?? 0,
    myReaction: reactionName(c.likes?.[0]?.value),
    ...(c._count?.replies !== undefined && { replyCount: c._count.replies }),
    ...(c.replyTo && {
      replyTo: { color: commentColor(c.seriesId, c.replyTo.userId), isMine: !!viewer?.id && c.replyTo.userId === viewer.id },
    }),
  };
}

function parseCursor(raw: unknown): Date | null {
  if (typeof raw !== 'string') return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

// GET /api/v1/public/pdfs/:seriesSlug/comments?sort=newest|oldest&cursor=<ISO date>   (guests allowed)
export const getSeriesComments = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const series = await findSeries(String(req.params.seriesSlug));
    if (!series) {
      res.status(404).json({ success: false, message: 'Series not found' });
      return;
    }

    const oldestFirst = req.query.sort === 'oldest';
    const cursor = parseCursor(req.query.cursor ?? req.query.before);
    const where = {
      seriesId: series.id,
      parentId: null, // top-level only; replies load per thread
      ...(cursor && { createdAt: oldestFirst ? { gt: cursor } : { lt: cursor } }),
    };

    const [rows, total] = await Promise.all([
      prisma.pdfComment.findMany({
        where,
        orderBy: { createdAt: oldestFirst ? 'asc' : 'desc' },
        take: PAGE_SIZE + 1,
        select: commentSelect(req.user, true),
      }),
      prisma.pdfComment.count({ where: { seriesId: series.id } }), // comments + replies, like YouTube
    ]);

    res.json({
      success: true,
      data: {
        total,
        hasMore: rows.length > PAGE_SIZE,
        comments: rows.slice(0, PAGE_SIZE).map((c) => toClient(c, req.user)),
      },
    });
  } catch (error) {
    console.error('[getSeriesComments]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// GET /api/v1/public/pdfs/comments/:id/replies?cursor=<ISO date>   (guests allowed, oldest first)
export const getCommentReplies = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const cursor = parseCursor(req.query.cursor);
    const rows = await prisma.pdfComment.findMany({
      where: { parentId: String(req.params.id), ...(cursor && { createdAt: { gt: cursor } }) },
      orderBy: { createdAt: 'asc' },
      take: PAGE_SIZE + 1,
      select: commentSelect(req.user),
    });
    res.json({
      success: true,
      data: { hasMore: rows.length > PAGE_SIZE, replies: rows.slice(0, PAGE_SIZE).map((c) => toClient(c, req.user)) },
    });
  } catch (error) {
    console.error('[getCommentReplies]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// POST /api/v1/public/pdfs/:seriesSlug/comments   { body, replyToId? }
export const createSeriesComment = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user!.id;
    const body = cleanCommentBody(req.body?.body);
    if (!body) {
      res.status(400).json({ success: false, message: 'Write something first' });
      return;
    }
    if (body.length > COMMENT_MAX_LENGTH) {
      res.status(400).json({ success: false, message: `Comments can be up to ${COMMENT_MAX_LENGTH} characters` });
      return;
    }

    const series = await findSeries(String(req.params.seriesSlug));
    if (!series) {
      res.status(404).json({ success: false, message: 'Series not found' });
      return;
    }

    // Spam limits, counted across all series
    const now = Date.now();
    const recent = await prisma.pdfComment.findMany({
      where: { userId, createdAt: { gt: new Date(now - 60 * 60 * 1000) } },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true, body: true, seriesId: true },
    });
    if (recent[0] && now - recent[0].createdAt.getTime() < MIN_GAP_MS) {
      res.status(429).json({ success: false, message: 'Please wait a few seconds before commenting again' });
      return;
    }
    if (recent.length >= HOURLY_LIMIT) {
      res.status(429).json({ success: false, message: "You've commented a lot this hour — please try again later" });
      return;
    }
    if (recent.some((c) => c.seriesId === series.id && c.body === body)) {
      res.status(400).json({ success: false, message: 'You already posted this comment' });
      return;
    }

    // Replying: any comment or reply in this series. Replies stay one level deep,
    // so a reply to a reply joins the same thread and remembers whom it answers.
    let parentId: string | null = null;
    let replyToId: string | null = null;
    if (req.body?.replyToId) {
      const target = await prisma.pdfComment.findUnique({
        where: { id: String(req.body.replyToId) },
        select: { id: true, seriesId: true, parentId: true },
      });
      if (!target || target.seriesId !== series.id) {
        res.status(404).json({ success: false, message: 'That comment was deleted' });
        return;
      }
      parentId = target.parentId ?? target.id;
      replyToId = target.parentId ? target.id : null;
    }

    const comment = await prisma.pdfComment.create({
      data: { seriesId: series.id, userId, body, parentId, replyToId },
      select: commentSelect(req.user),
    });

    res.status(201).json({
      success: true,
      data: { ...toClient(comment, req.user), ...(parentId ? { parentId } : { replyCount: 0 }) },
    });
  } catch (error) {
    console.error('[createSeriesComment]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// DELETE /api/v1/public/pdfs/comments/:id   (own comment, or any comment for admins)
export const deleteSeriesComment = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const comment = await prisma.pdfComment.findUnique({
      where: { id: String(req.params.id) },
      select: { userId: true, _count: { select: { replies: true } } },
    });
    if (!comment) {
      res.status(404).json({ success: false, message: 'Comment not found' });
      return;
    }
    if (comment.userId !== req.user!.id && req.user!.role !== 'ADMIN') {
      res.status(403).json({ success: false, message: 'You can only delete your own comments' });
      return;
    }
    await prisma.pdfComment.delete({ where: { id: String(req.params.id) } });
    // Deleting a comment removes its replies too; tell the page how many went
    res.json({ success: true, message: 'Comment deleted', data: { removed: 1 + (comment._count?.replies ?? 0) } });
  } catch (error) {
    console.error('[deleteSeriesComment]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// PUT /api/v1/public/pdfs/comments/:id/like      { reaction: 'like' | 'dislike' }  (default like)
// DELETE /api/v1/public/pdfs/comments/:id/like   remove your like or dislike
// Like YouTube: anyone signed in can react to any comment, their own included.
// Idempotent; replies with the viewer's reaction and the fresh like count.
async function setReaction(req: AuthRequest, res: Response, reaction: Reaction): Promise<void> {
  try {
    const userId = req.user!.id;
    const commentId = String(req.params.id);
    const comment = await prisma.pdfComment.findUnique({ where: { id: commentId }, select: { id: true } });
    if (!comment) {
      res.status(404).json({ success: false, message: 'That comment was deleted' });
      return;
    }

    if (reaction) {
      const value = reaction === 'dislike' ? -1 : 1;
      await prisma.pdfCommentLike.upsert({
        where: { commentId_userId: { commentId, userId } },
        create: { commentId, userId, value },
        update: { value },
      });
    } else {
      await prisma.pdfCommentLike.deleteMany({ where: { commentId, userId } });
    }

    const likeCount = await prisma.pdfCommentLike.count({ where: { commentId, value: 1 } });
    res.json({ success: true, data: { myReaction: reaction, likeCount } });
  } catch (error) {
    console.error('[setCommentReaction]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
}

export const likeSeriesComment = (req: AuthRequest, res: Response) =>
  setReaction(req, res, req.body?.reaction === 'dislike' ? 'dislike' : 'like');
export const unlikeSeriesComment = (req: AuthRequest, res: Response) => setReaction(req, res, null);
