import { Request, Response } from 'express';
import prisma from '../lib/prisma';
import { uploadReceipt } from '../lib/cloudinary';
import { dispatchNotification } from './notification.controller';
import { resolveTgFileUrl } from './auth.controller';
import { AuthRequest } from '../middleware/auth.middleware';
import { getIO } from '../lib/socket';
import { getPaymentSettings, isMethodEnabled } from '../lib/paymentSettings';
import { addDays, isBadgeLive, isRenewalPending } from '../lib/badgeState';

// ─── In-memory TTL cache for hasActiveBadge ───────────────────────────────────
// Avoids a DB round-trip on every page load for authenticated users.
// Badge status changes at most once per day; 60-second TTL is plenty.
interface BadgeCacheEntry { value: boolean; expiresAt: number; }
const badgeCache = new Map<string, BadgeCacheEntry>();
const BADGE_CACHE_TTL_MS = 60_000; // 60 seconds

/** Invalidate the cache for a specific user (call after any badge mutation). */
export function invalidateBadgeCache(userId: string): void {
  badgeCache.delete(userId);
}

// ─── Helper: check if a user has an active badge ─────────────────────────────
export async function hasActiveBadge(userId: string): Promise<boolean> {
  const now = Date.now();
  const cached = badgeCache.get(userId);
  if (cached && cached.expiresAt > now) return cached.value;

  const badge = await prisma.superBadge.findUnique({
    where: { userId },
    select: { status: true, expiresAt: true },
  });
  const value = isBadgeLive(badge);
  badgeCache.set(userId, { value, expiresAt: now + BADGE_CACHE_TTL_MS });
  return value;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
class BadgeRequestError extends Error {
  constructor(public status: number, message: string) { super(message); }
}


// ─────────────────────────────────────────────────────────────────────────────
// GET /api/v1/badge/plans
// List all active badge plans (sorted by display order)
// ─────────────────────────────────────────────────────────────────────────────
export const getBadgePlans = async (_req: Request, res: Response): Promise<void> => {
  try {
    const plans = await prisma.superBadgePlan.findMany({
      where: { isActive: true },
      orderBy: { order: 'asc' },
      select: {
        id: true,
        name: true,
        durationDays: true,
        price: true,
        order: true,
      },
    });
    // Plans change only when admin adds/edits one — safe to cache for 5 minutes.
    res.set('Cache-Control', 'public, max-age=300, stale-while-revalidate=60');
    res.json({ success: true, data: plans });
  } catch (error) {
    console.error('[getBadgePlans]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/v1/badge/status
// Get the current user's badge status
// ─────────────────────────────────────────────────────────────────────────────
export const getBadgeStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, message: 'Unauthorized' });
      return;
    }

    const badge = await prisma.superBadge.findUnique({
      where: { userId },
      include: { plan: { select: { name: true, durationDays: true } } },
    });

    if (!badge) {
      res.json({ success: true, data: null });
      return;
    }

    const isActive = isBadgeLive(badge);

    res.json({
      success: true,
      data: {
        id: badge.id,
        // A renewal under review still counts as an active badge for the website
        status: isActive ? 'ACTIVE' : badge.status,
        isActive,
        renewalPending: isRenewalPending(badge),
        expiresAt: badge.expiresAt,
        planName: badge.plan.name,
        durationDays: badge.plan.durationDays,
        createdAt: badge.createdAt,
      },
    });
  } catch (error) {
    console.error('[getBadgeStatus]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/v1/badge/purchase
// Purchase or extend a badge.
// Body: { planId, paymentMethod: 'WALLET' | 'BANK' }
// File (optional): receipt image (required for BANK)
// ─────────────────────────────────────────────────────────────────────────────
export const purchaseBadge = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      res.status(401).json({ success: false, message: 'Unauthorized' });
      return;
    }

    const { planId, paymentMethod } = req.body;

    if (!planId || !paymentMethod) {
      res.status(400).json({ success: false, message: 'planId and paymentMethod are required' });
      return;
    }

    if (!['WALLET', 'BANK', 'CRYPTO', 'BINANCE'].includes(paymentMethod)) {
      res.status(400).json({ success: false, message: 'Invalid payment method' });
      return;
    }

    // Admin can switch payment methods off in /admin/payment-methods
    if (paymentMethod !== 'WALLET' && !isMethodEnabled(await getPaymentSettings(), paymentMethod)) {
      res.status(400).json({ success: false, message: 'This payment method is not available right now. Please choose another one.' });
      return;
    }

    // Fetch plan
    const plan = await prisma.superBadgePlan.findUnique({
      where: { id: planId },
      select: { id: true, name: true, durationDays: true, price: true, isActive: true },
    });

    if (!plan || !plan.isActive) {
      res.status(404).json({ success: false, message: 'Badge plan not found or inactive' });
      return;
    }

    // ── Wallet payment: first purchase only (renewals can't use the wallet) ──
    if (paymentMethod === 'WALLET') {
      const current = await prisma.superBadge.findUnique({ where: { userId }, select: { status: true, expiresAt: true } });
      if (isBadgeLive(current)) {
        res.status(400).json({ success: false, message: "Super Badge renewals can't be paid from the wallet. Please use bank transfer, Binance Pay or crypto." });
        return;
      }
      let expiresAt: Date;
      let extended: boolean;
      try {
        ({ expiresAt, extended } = await prisma.$transaction(async (tx) => {
          // Conditional decrement: never lets the balance go negative, and two
          // fast clicks can't both pass a stale balance check.
          const charged = await tx.user.updateMany({
            where: { id: userId, walletBalance: { gte: plan.price } },
            data: { walletBalance: { decrement: plan.price } },
          });
          if (charged.count === 0) {
            throw new BadgeRequestError(400, `Insufficient wallet balance. This plan costs ${plan.price.toFixed(2)}.`);
          }

          const now = new Date();
          const existing = await tx.superBadge.findUnique({
            where: { userId },
            select: { status: true, expiresAt: true },
          });
          const live = isBadgeLive(existing, now);
          // Renewal stacks on top of the remaining time; otherwise it starts now
          const newExpiry = addDays(live ? existing!.expiresAt : now, plan.durationDays);

          await tx.superBadge.upsert({
            where: { userId },
            create: { userId, planId: plan.id, status: 'ACTIVE', expiresAt: newExpiry, paymentMethod: 'WALLET' },
            update: { planId: plan.id, status: 'ACTIVE', expiresAt: newExpiry, paymentMethod: 'WALLET', receiptUrl: null },
          });
          await tx.walletTransaction.create({
            data: {
              userId,
              amount: plan.price,
              type: 'BADGE_PURCHASE',
              description: `Super Badge ${live ? 'extended' : 'purchased'} — ${plan.name}`,
            },
          });
          return { expiresAt: newExpiry, extended: live };
        }));
      } catch (e) {
        if (e instanceof BadgeRequestError) {
          res.status(e.status).json({ success: false, message: e.message });
          return;
        }
        throw e;
      }

      await dispatchNotification(
        userId,
        'badge_activated',
        '🏅 Super Badge Activated!',
        `Your Super Badge is now active until ${expiresAt.toLocaleDateString()}. Enjoy unlimited previews & saveable videos!`
      );

      // Invalidate cache so the next hasActiveBadge call hits the DB
      invalidateBadgeCache(userId);

      // Notify the user's browser via Socket.io so polling can stop immediately
      try {
        getIO().to(`user:${userId}`).emit('badge:activated', {
          status: 'ACTIVE',
          expiresAt: expiresAt.toISOString(),
        });
      } catch { /* socket not initialized — safe to ignore */ }

      res.json({
        success: true,
        message: extended ? 'Super Badge extended successfully' : 'Super Badge activated!',
        data: { expiresAt },
      });
      return;
    }

    // ── Bank / Crypto / Binance payment: save proof, wait for admin review ────
    if (paymentMethod !== 'WALLET') {
      const existingBadge = await prisma.superBadge.findUnique({
        where: { userId },
        select: { status: true, expiresAt: true },
      });
      // Renewal: any receipt-based method (bank, Binance, crypto) — never the wallet
      const isRenewal = isBadgeLive(existingBadge);

      // Validate the proof before uploading anything
      let receiptUrl: string | null = null;
      if (paymentMethod === 'BANK' || paymentMethod === 'BINANCE') {
        if (!req.file) {
          res.status(400).json({ success: false, message: 'Receipt is required' });
          return;
        }
      } else {
        const txHash = typeof req.body.txHash === 'string' ? req.body.txHash.trim() : '';
        if (!txHash) {
          res.status(400).json({ success: false, message: 'TX Hash is required for Crypto' });
          return;
        }
        receiptUrl = `CRYPTO_TXID:${txHash}`;
      }
      if (req.file) {
        receiptUrl = await uploadReceipt(
          req.file.buffer,
          `badge-receipt-${Date.now()}-${Math.random().toString(36).slice(2)}`
        );
      }

      if (isRenewal) {
        // Keep the current expiry so perks stay on while the admin reviews the receipt.
        // A second receipt for the same renewal simply replaces the first one.
        await prisma.superBadge.update({
          where: { userId },
          data: { planId: plan.id, status: 'PENDING_PAYMENT', paymentMethod, receiptUrl },
        });
        invalidateBadgeCache(userId);
        await dispatchNotification(
          null,
          'system',
          '💳 Super Badge Renewal',
          `A badge holder renewed with ${plan.name} via ${paymentMethod}. Please verify the receipt.`
        );
        res.json({ success: true, message: 'Renewal submitted for review. Your badge stays active meanwhile.' });
        return;
      }

      // No badge, a pending one (replaced with this newer proof) or an expired one
      // the nightly cleanup hasn't removed yet — all become a fresh pending request.
      await prisma.superBadge.upsert({
        where: { userId },
        create: {
          userId,
          planId: plan.id,
          status: 'PENDING_PAYMENT',
          expiresAt: new Date(0), // set for real when an admin confirms
          paymentMethod,
          receiptUrl,
        },
        update: { planId: plan.id, status: 'PENDING_PAYMENT', expiresAt: new Date(0), paymentMethod, receiptUrl },
      });
      invalidateBadgeCache(userId);

      // Notify admins
      await dispatchNotification(
        null, // Global to admins
        'system',
        '💳 New Badge Purchase',
        `A user purchased ${plan.name} via ${paymentMethod}. Please verify the receipt.`
      );

      res.json({ success: true, message: 'Payment submitted for review.' });
      return;
    }
  } catch (error) {
    console.error('[purchaseBadge]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/v1/badge/admin/confirm/:badgeId   [ADMIN]
// Admin confirms a PENDING_PAYMENT badge → activates it
// ─────────────────────────────────────────────────────────────────────────────
export const adminConfirmBadge = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const badgeId = req.params.badgeId as string;

    const badge = await prisma.superBadge.findUnique({
      where: { id: badgeId },
      include: { plan: { select: { name: true, durationDays: true } } },
    });

    if (!badge) {
      res.status(404).json({ success: false, message: 'Badge not found' });
      return;
    }

    if (badge.status !== 'PENDING_PAYMENT') {
      res.status(400).json({ success: false, message: `Badge is already ${badge.status}` });
      return;
    }

    // Renewal: add on top of the time left. First purchase: count from confirmation.
    const now = new Date();
    const renewal = badge.expiresAt > now;
    const expiresAt = addDays(renewal ? badge.expiresAt : now, badge.plan.durationDays);

    // Only flips a badge that is still pending — a second click gets a 400
    const confirmed = await prisma.superBadge.updateMany({
      where: { id: badgeId, status: 'PENDING_PAYMENT' },
      data: { status: 'ACTIVE', expiresAt },
    });
    if (confirmed.count === 0) {
      res.status(400).json({ success: false, message: 'Badge was already handled' });
      return;
    }

    // Invalidate cache immediately so the next request sees ACTIVE
    invalidateBadgeCache(badge.userId);

    await dispatchNotification(
      badge.userId,
      'badge_activated',
      renewal ? '🏅 Super Badge Renewed!' : '🏅 Super Badge Activated!',
      renewal
        ? `Your renewal payment was confirmed. Your Super Badge now runs until ${expiresAt.toLocaleDateString()}.`
        : `Your Super Badge payment was confirmed! Badge active until ${expiresAt.toLocaleDateString()}. Enjoy unlimited previews & saveable videos!`
    );

    // Push real-time event so the frontend stops polling immediately
    try {
      getIO().to(`user:${badge.userId}`).emit('badge:activated', {
        status: 'ACTIVE',
        expiresAt: expiresAt.toISOString(),
      });
    } catch { /* socket not initialized — safe to ignore */ }

    res.json({
      success: true,
      message: renewal ? 'Renewal confirmed' : 'Badge confirmed and activated',
      data: { expiresAt },
    });
  } catch (error) {
    console.error('[adminConfirmBadge]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/v1/badge/admin/reject/:badgeId    [ADMIN]
// Admin rejects a PENDING_PAYMENT badge — deletes it so user can retry
// ─────────────────────────────────────────────────────────────────────────────
export const adminRejectBadge = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const badgeId = req.params.badgeId as string;

    const badge = await prisma.superBadge.findUnique({
      where: { id: badgeId },
      select: { status: true, userId: true, expiresAt: true },
    });

    if (!badge) {
      res.status(404).json({ success: false, message: 'Badge not found' });
      return;
    }

    if (badge.status !== 'PENDING_PAYMENT') {
      res.status(400).json({ success: false, message: 'Can only reject PENDING_PAYMENT badges' });
      return;
    }

    // Rejected renewal: the badge they already paid for keeps running
    if (isRenewalPending(badge)) {
      await prisma.superBadge.updateMany({
        where: { id: badgeId, status: 'PENDING_PAYMENT' },
        data: { status: 'ACTIVE' },
      });
      invalidateBadgeCache(badge.userId);
      await dispatchNotification(
        badge.userId,
        'badge_rejected',
        '❌ Super Badge Renewal Rejected',
        `Your renewal receipt was rejected. Your current Super Badge stays active until ${badge.expiresAt.toLocaleDateString()}. Please contact support or try again with a valid receipt.`
      );
      res.json({ success: true, message: 'Renewal rejected — current badge kept' });
      return;
    }

    await prisma.superBadge.delete({ where: { id: badgeId } });

    // Clear cache — badge is gone
    invalidateBadgeCache(badge.userId);

    await dispatchNotification(
      badge.userId,
      'badge_rejected',
      '❌ Super Badge Payment Rejected',
      'Your Super Badge payment receipt was rejected. Please contact support or try again with a valid receipt.'
    );

    res.json({ success: true, message: 'Badge rejected and deleted' });
  } catch (error) {
    console.error('[adminRejectBadge]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// DELETE /api/v1/badge/admin/:id             [ADMIN]
// Delete a badge holder (revoke badge)
// ─────────────────────────────────────────────────────────────────────────────
export const adminDeleteBadgeHolder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;

    const badge = await prisma.superBadge.findUnique({ where: { id } });
    if (!badge) {
      res.status(404).json({ success: false, message: 'Badge not found' });
      return;
    }

    await prisma.superBadge.delete({ where: { id } });

    // Clear cache — badge is gone
    invalidateBadgeCache(badge.userId);

    res.json({ success: true, message: 'Badge revoked and deleted' });
  } catch (error) {
    console.error('[adminDeleteBadgeHolder]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/v1/badge/admin/list               [ADMIN]
// List all badge holders (active + pending)
// ─────────────────────────────────────────────────────────────────────────────
export const adminListBadges = async (_req: Request, res: Response): Promise<void> => {
  try {
    const badges = await prisma.superBadge.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { id: true, firstName: true, telegramUsername: true, photoUrl: true } },
        plan: { select: { name: true, durationDays: true, price: true } },
      },
    });

    const formattedBadges = await Promise.all(badges.map(async (badge) => ({
      ...badge,
      user: {
        ...badge.user,
        photoUrl: await resolveTgFileUrl(badge.user.photoUrl || null, badge.user.id)
      }
    })));

    res.json({ success: true, data: formattedBadges });
  } catch (error) {
    console.error('[adminListBadges]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// Admin: CRUD for badge plans
// ─────────────────────────────────────────────────────────────────────────────
export const adminGetPlans = async (_req: Request, res: Response): Promise<void> => {
  try {
    const plans = await prisma.superBadgePlan.findMany({ orderBy: { order: 'asc' } });
    res.json({ success: true, data: plans });
  } catch (error) {
    console.error('[adminGetPlans]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const adminCreatePlan = async (req: Request, res: Response): Promise<void> => {
  try {
    const { name, durationDays, price, order } = req.body;
    if (!name || !durationDays || !price) {
      res.status(400).json({ success: false, message: 'name, durationDays, price are required' });
      return;
    }
    const plan = await prisma.superBadgePlan.create({
      data: { name, durationDays: Number(durationDays), price: Number(price), order: Number(order ?? 0) },
    });
    res.json({ success: true, data: plan });
  } catch (error) {
    console.error('[adminCreatePlan]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const adminUpdatePlan = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const { name, durationDays, price, order, isActive } = req.body;
    const plan = await prisma.superBadgePlan.update({
      where: { id },
      data: {
        ...(name !== undefined && { name }),
        ...(durationDays !== undefined && { durationDays: Number(durationDays) }),
        ...(price !== undefined && { price: Number(price) }),
        ...(order !== undefined && { order: Number(order) }),
        ...(isActive !== undefined && { isActive: Boolean(isActive) }),
      },
    });
    res.json({ success: true, data: plan });
  } catch (error) {
    console.error('[adminUpdatePlan]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const adminDeletePlan = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    
    const badgesCount = await prisma.superBadge.count({ where: { planId: id } });
    if (badgesCount > 0) {
      res.status(400).json({ 
        success: false, 
        message: 'Cannot delete plan because it is currently in use by users. Please deactivate it instead.' 
      });
      return;
    }

    await prisma.superBadgePlan.delete({ where: { id } });
    res.json({ success: true, message: 'Plan deleted' });
  } catch (error) {
    console.error('[adminDeletePlan]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};
