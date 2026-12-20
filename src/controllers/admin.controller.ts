import { Response } from 'express';
import { OrderStatus, AuditAction } from '@prisma/client';
import prisma from '../lib/prisma';
import { AuthRequest } from '../middleware/auth.middleware';
import { getIO } from '../lib/socket';
import { videoDeliveryQueue } from '../jobs/video.queue';
import { uploadBanner, deleteCloudinaryImages, uploadMedia } from '../lib/cloudinary';
import { mainBot } from '../bots/main.bot';
import { specialBot } from '../bots/special.bot';
import { InputFile } from 'grammy';
import jwt from 'jsonwebtoken';
import config from '../config';
import { dispatchNotification } from './notification.controller';
import { syncTelegramProfile, resolveTgFileUrl } from './auth.controller';
import { getPaymentSettings, savePaymentSettings, normalizePaymentSettings, validatePaymentSettings } from '../lib/paymentSettings';

// ─── Get all bots with stats ───────────────────────────────────────────────
export const getBots = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const bots = await prisma.bot.findMany({
      include: { _count: { select: { videos: true } } },
      orderBy: { category: 'asc' },
    });

    res.json({
      success: true,
      data: bots.map((bot) => ({
        id: bot.id,
        name: bot.name,
        category: bot.category,
        label: bot.label || bot.category, // fall back to slug if label not set
        collectionMode: bot.collectionMode,
        collectVideos: bot.collectVideos,
        collectPhotos: bot.collectPhotos,
        totalVideos: bot._count.videos,
        minVideoCount: bot.minVideoCount,
        pricePerVideo: bot.pricePerVideo,
        showPreviews: bot.showPreviews,
        hasToken: !!bot.token, // indicates whether a token is saved (never expose the token itself)
      })),
    });
  } catch (error) {
    console.error('[getBots]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Create a new bot for a category ──────────────────────────────────────
export const createBot = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { name, token, category, label, minVideoCount, pricePerVideo, collectVideos, collectPhotos, showPreviews } = req.body;

    if (!name || !token || !category || typeof category !== 'string' || category.trim() === '') {
      res.status(400).json({ success: false, message: 'name, bot token, and a valid category slug are required' });
      return;
    }

    // Normalise: uppercase slug, trim whitespace
    const categorySlug = category.trim().toUpperCase().replace(/\s+/g, '_');
    const displayLabel = (label || '').trim() || categorySlug;

    // Check if bot already exists for this category
    const existing = await prisma.bot.findUnique({ where: { category: categorySlug } });
    if (existing) {
      res.status(409).json({ success: false, message: `A bot for category ${categorySlug} already exists` });
      return;
    }

    const bot = await prisma.bot.create({
      data: {
        name: name.trim(),
        token: token.trim(),
        category: categorySlug,
        label: displayLabel,
        minVideoCount: minVideoCount ? parseInt(minVideoCount, 10) : 10,
        pricePerVideo: pricePerVideo ? parseFloat(pricePerVideo) : 5,
        collectVideos: collectVideos !== undefined ? Boolean(collectVideos) : true,
        collectPhotos: collectPhotos !== undefined ? Boolean(collectPhotos) : false,
        showPreviews: showPreviews !== undefined ? Boolean(showPreviews) : true,
      },
    });

    // Register bot instance dynamically
    const { registerCategoryBot } = await import('../bots/category.bot');
    const newBotInstance = registerCategoryBot(bot.category, bot.token!, bot.name);

    // ── Register webhook with Telegram + invalidate the cached router ──────────
    // Telegram needs to know the HTTPS endpoint for the new bot.
    // Then we reset the webhook router cache so the next incoming update
    // triggers a fresh rebuild that includes this new bot's route.
    const webhookBase   = config.webhookBaseUrl;
    const webhookSecret = config.webhookSecret || undefined;
    const slug = bot.name.replace(/^@/, '').toLowerCase();

    if (webhookBase && newBotInstance.bot) {
      // Tell Telegram where to deliver updates for this bot
      await newBotInstance.registerWebhook(webhookBase, slug, webhookSecret);

      // Invalidate the cached webhook router — rebuilt on next Telegram request
      const { resetWebhookRouter } = await import('../app');
      resetWebhookRouter();
      console.log(`[createBot] Webhook router reset — new route /webhooks/${slug} will be active on next request`);
    } else if (!webhookBase) {
      console.warn(`[createBot] WEBHOOK_BASE_URL not set — webhook for ${bot.name} not registered`);
    }

    res.status(201).json({
      success: true,
      message: `Bot for ${categorySlug} created successfully`,
      data: {
        id: bot.id,
        name: bot.name,
        category: bot.category,
        label: bot.label,
        minVideoCount: bot.minVideoCount,
        pricePerVideo: bot.pricePerVideo,
        collectionMode: bot.collectionMode,
        collectVideos: bot.collectVideos,
        collectPhotos: bot.collectPhotos,
        showPreviews: bot.showPreviews,
        totalVideos: 0,
      },
    });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      res.status(409).json({ success: false, message: 'A bot with that name or category already exists' });
      return;
    }
    console.error('[createBot]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Delete a bot (and its videos) ──────────────────────────────────────────
export const deleteBot = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);

    const bot = await prisma.bot.findUnique({ where: { id }, include: { _count: { select: { videos: true } } } });
    if (!bot) {
      res.status(404).json({ success: false, message: 'Bot not found' });
      return;
    }

    // Delete all videos for this bot first (to avoid FK constraint errors)
    await prisma.videos.deleteMany({ where: { botId: id } });
    await prisma.bot.delete({ where: { id } });

    res.json({
      success: true,
      message: `Bot for ${bot.category} deleted (${bot._count.videos} videos removed)`,
    });
  } catch (error) {
    console.error('[deleteBot]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Toggle collection mode ────────────────────────────────────────────────
export const toggleCollectionMode = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const { enabled } = req.body;

    const bot = await prisma.bot.update({
      where: { id },
      data: { collectionMode: Boolean(enabled) },
    });

    res.json({
      success: true,
      message: `Collection mode ${bot.collectionMode ? 'enabled' : 'disabled'} for ${bot.name}`,
      data: { id: bot.id, collectionMode: bot.collectionMode },
    });
  } catch (error) {
    console.error('[toggleCollectionMode]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Toggle badge-only flag on a bot ──────────────────────────────────────────
export const toggleBotBadgeOnly = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const { enabled } = req.body;

    const bot = await prisma.bot.update({
      where: { id },
      data: { badgeOnly: Boolean(enabled) },
    });

    res.json({
      success: true,
      message: `Badge-only ${bot.badgeOnly ? 'enabled' : 'disabled'} for ${bot.label || bot.name}`,
      data: { id: bot.id, badgeOnly: bot.badgeOnly },
    });
  } catch (error) {
    console.error('[toggleBotBadgeOnly]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Update bot settings (display name, bot handle, min video count, price) ───
// PATCH /admin/bots/:id/settings  { label?, name?, minVideoCount?, pricePerVideo? }
export const updateBotSettings = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const { label, name, token, minVideoCount, pricePerVideo, collectVideos, collectPhotos, showPreviews, badgeOnly } = req.body;

    const data: { label?: string; name?: string; token?: string; minVideoCount?: number; pricePerVideo?: number; collectVideos?: boolean; collectPhotos?: boolean; showPreviews?: boolean; badgeOnly?: boolean } = {};

    if (label !== undefined) {
      if (typeof label !== 'string' || !label.trim()) {
        res.status(400).json({ success: false, message: 'Display name cannot be empty' });
        return;
      }
      data.label = label.trim();
    }

    if (token !== undefined) {
      if (typeof token !== 'string' || !token.trim()) {
        res.status(400).json({ success: false, message: 'Token cannot be empty' });
        return;
      }
      const trimmedToken = token.trim();
      // Basic Telegram token format: digits:alphanumeric (token part is typically 35 chars but allow 30+)
      if (!/^\d+:[A-Za-z0-9_-]{30,}$/.test(trimmedToken)) {
        res.status(400).json({ success: false, message: 'Invalid Telegram bot token format' });
        return;
      }
      // Verify token with Telegram and auto-resolve the bot's @username handle
      try {
        const { Bot: GrammyBot } = await import('grammy');
        const me = await new GrammyBot(trimmedToken).api.getMe();
        if (me.username) {
          data.name = `@${me.username}`;
        }
      } catch {
        res.status(400).json({ success: false, message: 'Invalid or inactive Telegram bot token' });
        return;
      }
      data.token = trimmedToken;
    }

    if (name !== undefined && !data.name) {
      if (typeof name !== 'string' || !name.trim()) {
        res.status(400).json({ success: false, message: 'Bot handle cannot be empty' });
        return;
      }
      data.name = name.trim();
    }

    if (minVideoCount !== undefined) {
      const count = parseInt(minVideoCount, 10);
      if (isNaN(count) || count < 1) {
        res.status(400).json({ success: false, message: 'minVideoCount must be a positive integer' });
        return;
      }
      data.minVideoCount = count;
    }

    if (pricePerVideo !== undefined) {
      const price = parseFloat(pricePerVideo);
      if (isNaN(price) || price < 0) {
        res.status(400).json({ success: false, message: 'pricePerVideo must be a non-negative number' });
        return;
      }
      data.pricePerVideo = price;
    }

    if (collectVideos !== undefined) {
      data.collectVideos = Boolean(collectVideos);
    }

    if (collectPhotos !== undefined) {
      data.collectPhotos = Boolean(collectPhotos);
    }

    if (showPreviews !== undefined) {
      data.showPreviews = Boolean(showPreviews);
    }

    if (badgeOnly !== undefined) {
      data.badgeOnly = Boolean(badgeOnly);
    }

    if (Object.keys(data).length === 0) {
      res.status(400).json({ success: false, message: 'No valid fields to update' });
      return;
    }

    const bot = await prisma.bot.update({
      where: { id },
      data,
    });

    // If the token was updated, hot-swap the live bot instance
    if (data.token) {
      try {
        const { registerCategoryBot, categoryBots } = await import('../bots/category.bot');
        const config = await import('../config');
        // Deregister old webhook before swapping
        if (categoryBots[bot.category]?.hasToken) {
          await categoryBots[bot.category].deregisterWebhook();
        }
        const newBotInstance = registerCategoryBot(bot.category, data.token, bot.name);
        const baseUrl = config.default.webhookBaseUrl;
        if (baseUrl && newBotInstance.hasToken) {
          const slug = bot.name.replace(/^@/, '').toLowerCase();
          await newBotInstance.registerWebhook(baseUrl, slug, config.default.webhookSecret);
          // ── Invalidate the cached webhook router so the new bot's route is active ──
          // Without this, the Express router still serves the OLD bot instance for
          // POST /webhooks/<slug> even though the token & grammY instance were swapped.
          const { resetWebhookRouter } = await import('../app');
          resetWebhookRouter();
          console.log(`[updateBotSettings] ✅ Hot-swapped bot for category ${bot.category} — webhook router reset`);
        }
      } catch (swapErr) {
        console.error('[updateBotSettings] ⚠️  Bot hot-swap failed (DB updated OK):', swapErr);
      }
    }

    // Return sanitized bot object — never expose the raw token to the frontend
    const { token: _omitToken, ...safeBot } = bot as typeof bot & { token?: string };
    res.json({
      success: true,
      message: `Settings updated for ${bot.label || bot.name}`,
      data: { ...safeBot, hasToken: !!bot.token },
    });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      res.status(409).json({ success: false, message: 'A bot with that handle already exists' });
      return;
    }
    console.error('[updateBotSettings]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Update bot banner ───────────────────────────────────────────────────────
// PATCH /admin/bots/:id/banner
export const updateBotBanner = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);

    // 1. Check if bot exists
    const bot = await prisma.bot.findUnique({ where: { id } });
    if (!bot) {
      res.status(404).json({ success: false, message: 'Bot not found' });
      return;
    }

    if (!req.file) {
      res.status(400).json({ success: false, message: 'No image file provided' });
      return;
    }

    // 2. Upload new banner to Cloudinary
    const filename = `bot_${bot.category}_${Date.now()}`;
    const secureUrl = await uploadBanner(req.file.buffer, filename);

    // 3. Delete old banner from Cloudinary if it exists
    if (bot.bannerUrl) {
      await deleteCloudinaryImages([bot.bannerUrl]).catch(e => {
        console.error('[updateBotBanner] Failed to delete old banner:', e);
      });
    }

    // 4. Save to database
    const updatedBot = await prisma.bot.update({
      where: { id },
      data: { bannerUrl: secureUrl },
    });

    res.json({
      success: true,
      message: 'Banner updated successfully',
      data: { id: updatedBot.id, bannerUrl: updatedBot.bannerUrl },
    });
  } catch (error) {
    console.error('[updateBotBanner]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Telegram Bot Profile helpers ────────────────────────────────────────────
// GET /admin/bots/:id/telegram-info
export const getBotTelegramInfo = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const bot = await prisma.bot.findUnique({ where: { id } });
    if (!bot) { res.status(404).json({ success: false, message: 'Bot not found' }); return; }
    if (!bot.token) { res.status(400).json({ success: false, message: 'Bot has no token set' }); return; }

    const { Bot: GrammyBot } = await import('grammy');
    const tempBot = new GrammyBot(bot.token);
    const me = await tempBot.api.getMe();
    res.json({ success: true, data: { id: me.id, username: me.username, first_name: me.first_name } });
  } catch (error) {
    console.error('[getBotTelegramInfo]', error);
    res.status(500).json({ success: false, message: 'Failed to fetch bot info from Telegram' });
  }
};

// PATCH /admin/bots/:id/telegram-name
export const setBotTelegramName = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const { name } = req.body;
    if (!name || typeof name !== 'string') { res.status(400).json({ success: false, message: 'name is required' }); return; }

    const bot = await prisma.bot.findUnique({ where: { id } });
    if (!bot) { res.status(404).json({ success: false, message: 'Bot not found' }); return; }
    if (!bot.token) { res.status(400).json({ success: false, message: 'Bot has no token set' }); return; }

    const { Bot: GrammyBot } = await import('grammy');
    const tempBot = new GrammyBot(bot.token);
    await tempBot.api.setMyName(name);
    res.json({ success: true, message: 'Bot display name updated on Telegram' });
  } catch (error) {
    console.error('[setBotTelegramName]', error);
    res.status(500).json({ success: false, message: 'Failed to set bot name' });
  }
};

// PATCH /admin/bots/:id/telegram-description
export const setBotTelegramDescription = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const { description } = req.body;

    const bot = await prisma.bot.findUnique({ where: { id } });
    if (!bot) { res.status(404).json({ success: false, message: 'Bot not found' }); return; }
    if (!bot.token) { res.status(400).json({ success: false, message: 'Bot has no token set' }); return; }

    const { Bot: GrammyBot } = await import('grammy');
    const tempBot = new GrammyBot(bot.token);
    await tempBot.api.setMyDescription(description ?? '');
    res.json({ success: true, message: 'Bot description updated on Telegram' });
  } catch (error) {
    console.error('[setBotTelegramDescription]', error);
    res.status(500).json({ success: false, message: 'Failed to set bot description' });
  }
};

// POST /admin/bots/:id/telegram-photo
export const setBotTelegramPhoto = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);

    const bot = await prisma.bot.findUnique({ where: { id } });
    if (!bot) { res.status(404).json({ success: false, message: 'Bot not found' }); return; }
    if (!bot.token) { res.status(400).json({ success: false, message: 'Bot has no token set' }); return; }
    if (!req.file) { res.status(400).json({ success: false, message: 'No photo file provided' }); return; }

    const { Bot: GrammyBot, InputFile } = await import('grammy');
    const tempBot = new GrammyBot(bot.token);
    const inputFile = new InputFile(req.file.buffer, req.file.originalname);
    await tempBot.api.setMyProfilePhoto({ type: 'static', photo: inputFile });
    res.json({ success: true, message: 'Bot profile photo updated on Telegram' });
  } catch (error) {
    console.error('[setBotTelegramPhoto]', error);
    res.status(500).json({ success: false, message: 'Failed to upload bot profile photo' });
  }
};

// ─── Update bot min video count (kept for backwards-compat) ───────────────
export const updateBotMinVideoCount = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const { minVideoCount } = req.body;

    const count = parseInt(minVideoCount, 10);
    if (isNaN(count) || count < 1) {
      res.status(400).json({ success: false, message: 'minVideoCount must be a positive integer' });
      return;
    }

    const bot = await prisma.bot.update({
      where: { id },
      data: { minVideoCount: count },
    });

    res.json({
      success: true,
      message: `Minimum video count updated to ${count} for ${bot.name}`,
      data: { id: bot.id, minVideoCount: bot.minVideoCount },
    });
  } catch (error) {
    console.error('[updateBotMinVideoCount]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Clear all videos for a bot ────────────────────────────────────────────
export const clearBotVideos = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);

    const bot = await prisma.bot.findUnique({ where: { id } });
    if (!bot) {
      res.status(404).json({ success: false, message: 'Bot not found' });
      return;
    }

    // Fetch all videos for this bot
    const videos = await prisma.videos.findMany({
      where: { botId: id },
      select: { id: true, thumbnailUrl: true },
    });

    const videoIds = videos.map(v => v.id);
    const thumbnailUrls = videos.map(v => v.thumbnailUrl).filter(Boolean) as string[];

    if (videoIds.length > 0) {
      // Delete delivery records referencing these videos first (FK constraint)
      await prisma.videoDelivery.deleteMany({ where: { videoId: { in: videoIds } } });

      // Now delete the videos themselves
      await prisma.videos.deleteMany({ where: { id: { in: videoIds } } });

      // Fire-and-forget Cloudinary thumbnail cleanup
      if (thumbnailUrls.length > 0) {
        deleteCloudinaryImages(thumbnailUrls).catch(err => {
          console.error('[clearBotVideos] Cloudinary cleanup error:', err);
        });
      }
    }

    // Reset the bot's video counter
    await prisma.bot.update({ where: { id }, data: { totalVideos: 0 } });

    res.json({
      success: true,
      message: `Cleared ${videoIds.length} video(s) from ${bot.name}.`,
      data: { deleted: videoIds.length, remaining: 0 },
    });
  } catch (error) {
    console.error('[clearBotVideos]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};


// ─── Export Users to CSV ───────────────────────────────────────────────────────
export const exportUsersCSV = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const users = await prisma.user.findMany({
      select: {
        id: true,
        telegramId: true,
        telegramUsername: true,
        firstName: true,
        lastName: true,
        role: true,
        isBanned: true,
        lastIpAddress: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    const header = ['ID', 'Telegram ID', 'Telegram Username', 'First Name', 'Last Name', 'Role', 'Status', 'Last IP', 'Joined Date'].join(',') + '\n';
    
    const rows = users.map(u => {
      // Escape fields properly: wrap in quotes and escape internal quotes
      const esc = (val: any) => {
        if (!val) return '""';
        const str = String(val).replace(/"/g, '""');
        return `"${str}"`;
      };

      return [
        esc(u.id),
        esc(u.telegramId ? u.telegramId.toString() : ''),
        esc(u.telegramUsername),
        esc(u.firstName),
        esc(u.lastName),
        esc(u.role),
        esc(u.isBanned ? 'Banned' : 'Active'),
        esc(u.lastIpAddress),
        esc(new Date(u.createdAt).toISOString()),
      ].join(',');
    }).join('\n');

    const csvData = header + rows;

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename=buddystore_users.csv');
    res.status(200).send(csvData);
  } catch (error) {
    console.error('[exportUsersCSV]', error);
    res.status(500).json({ success: false, message: 'Server error during export' });
  }
};

// ─── Get all users (paginated) ─────────────────────────────────────────────────
export const getUsers = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const page  = Math.max(1, parseInt(String(req.query.page  ?? '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '50'), 10) || 50));
    const skip  = (page - 1) * limit;

    const [users, total, bannedIps] = await Promise.all([
      prisma.user.findMany({
        select: {
          id: true,
          telegramId: true,
          telegramUsername: true,
          firstName: true,
          lastName: true,
          languageCode: true,
          role: true,
          adminRole: true,
          isBanned: true,
          bannedAt: true,
          lastIpAddress: true,
          deviceType: true,
          lastLoginAt: true,
          photoUrl: true,
          createdAt: true,
          walletBalance: true,
          orders: { select: { receiptUrl: true, createdAt: true } },
          superBadge: { select: { status: true, expiresAt: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      prisma.user.count(),
      prisma.bannedIp.findMany({ select: { ip: true } }),
    ]);

    const bannedIpSet = new Set(bannedIps.map(b => b.ip));

    const mappedUsers = await Promise.all(users.map(async (u) => {
      const groups = new Set<string>();
      u.orders.forEach(o => {
        const timeKey = Math.floor(new Date(o.createdAt).getTime() / 5000);
        const key = `${o.receiptUrl || 'no-receipt'}_${timeKey}`;
        groups.add(key);
      });
      
      const { orders, ...rest } = u;
      return {
        ...rest,
        _count: { orders: groups.size },
        telegramId: rest.telegramId ? rest.telegramId.toString() : null,
        ipFlagged: !!(rest.lastIpAddress && bannedIpSet.has(rest.lastIpAddress)),
        photoUrl: await resolveTgFileUrl(rest.photoUrl || null, rest.id),
      };
    }));

    res.json({ success: true, data: mappedUsers, pagination: { page, limit, total, totalPages: Math.ceil(total / limit) } });

    // Background profile picture and details sync
    // Process sequentially to avoid Telegram rate-limiting
    (async () => {
      for (const u of users) {
        if (!u.telegramId) continue;
        try {
          const profile = await syncTelegramProfile(u.telegramId);
          if (profile) {
            const isUsernameChanged = profile.username && profile.username !== u.telegramUsername;
            await prisma.user.update({
              where: { id: u.id },
              data: { 
                photoUrl: profile.photoUrl,
                firstName: profile.firstName,
                lastName: profile.lastName,
                telegramUsername: profile.username || u.telegramUsername,
                ...(isUsernameChanged && {
                  oldTelegramUsername: u.telegramUsername,
                  usernameUpdatedAt: new Date(),
                })
              }
            });
          }
          // Small delay to respect Telegram's API limits
          await new Promise(resolve => setTimeout(resolve, 500));
        } catch (err) {
          // Ignore failures
        }
      }
    })();
  } catch (error) {
    console.error('[getUsers]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};



// ─── Get all orders (paginated + filterable) ──────────────────────────────────────
// Query params: ?page=1&limit=50&status=PENDING&category=MIXED
export const getAllOrders = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const page  = Math.max(1, parseInt(String(req.query.page  ?? '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '50'), 10) || 50));
    const skip  = (page - 1) * limit;

    // Optional filters
    const where: Record<string, unknown> = {};
    if (req.query.status && typeof req.query.status === 'string') {
      where.status = req.query.status;
    }
    if (req.query.category && typeof req.query.category === 'string') {
      where.category = req.query.category;
    }

    const [orders, total] = await Promise.all([
      prisma.order.findMany({
        where,
        include: {
          user: {
            select: { id: true, telegramUsername: true, firstName: true, lastName: true, photoUrl: true, superBadge: { select: { status: true, expiresAt: true } } },
          },
          _count: { select: { videoDeliveries: true } },
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      prisma.order.count({ where }),
    ]);

    res.json({
      success: true,
      data: await Promise.all(orders.map(async (order) => ({
        id: order.id,
        user: order.user
          ? { ...order.user, photoUrl: await resolveTgFileUrl(order.user.photoUrl || null, order.user.id) }
          : null,
        category: order.category,
        videoCount: order.videoCount,
        delivered: order._count.videoDeliveries,
        percentComplete: Math.round((order._count.videoDeliveries / order.videoCount) * 100),
        status: order.status,
        priceAmount: order.priceAmount,
        receiptUrl: order.receiptUrl,
        createdAt: order.createdAt,
        confirmedAt: order.confirmedAt,
      }))),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (error) {
    console.error('[getAllOrders]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Update order status (Confirm / Reject) ───────────────────────────────
export const updateOrderStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const { status } = req.body as { status: OrderStatus };

    if (!['CONFIRMED', 'REJECTED'].includes(status)) {
      res.status(400).json({ success: false, message: 'Status must be CONFIRMED or REJECTED' });
      return;
    }

    const order = await prisma.order.findUnique({
      where: { id },
      include: { user: { select: { id: true, telegramId: true } } },
    });
    if (!order) {
      res.status(404).json({ success: false, message: 'Order not found' });
      return;
    }

    // ── Stars-paid CONFIRMED orders: allow REJECTED with auto-refund ────────
    // Stars orders are created already CONFIRMED (payment is instant), so the
    // standard PENDING guard would block admin from ever cancelling them.
    // We carve out a special path: admin can REJECT a CONFIRMED Stars order
    // which triggers a Telegram Stars refund back to the user.
    const isStarsRefundPath =
      status === 'REJECTED' &&
      order.status === 'CONFIRMED' &&
      order.paymentMethod === 'STARS' &&
      !!order.starsTransactionId;

    if (!isStarsRefundPath && order.status !== 'PENDING') {
      res.status(400).json({ success: false, message: `Cannot change status of a ${order.status} order` });
      return;
    }

    // ── Issue Telegram Stars refund ──────────────────────────────────────────
    if (isStarsRefundPath) {
      const telegramUserId = order.user.telegramId?.toString();
      if (telegramUserId && order.starsTransactionId) {
        try {
          // Telegram allows refunds within 21 days of the original payment.
          await mainBot.api.refundStarPayment(parseInt(telegramUserId, 10), order.starsTransactionId);
          console.log(`[Admin] ⭐ Stars refunded for order ${order.id} → user ${telegramUserId}`);

          // Notify the user in Telegram
          await mainBot.api.sendMessage(
            telegramUserId,
            `✅ *Order Cancelled & Refunded*\n\nYour order has been cancelled by the admin and your Telegram Stars have been refunded. The Stars will appear in your account shortly.`,
            { parse_mode: 'Markdown' }
          ).catch(err => console.warn(`[Admin] Could not send refund notification to ${telegramUserId}:`, err));
        } catch (refundErr: any) {
          // Log but don't block — admin may still want to mark it as rejected
          // (e.g. if 21-day window has passed or Stars were already refunded)
          console.error(`[Admin] Stars refund failed for order ${order.id}:`, refundErr?.description ?? refundErr);
        }
      }
    }

    const updatedOrder = await prisma.order.update({
      where: { id },
      data: {
        status,
        confirmedAt: status === 'CONFIRMED' ? new Date() : undefined,
      },
    });

    // Notify the user's order page in real time (replaces their 5-second poll)
    try {
      getIO().to(`order:${id}`).emit('order:status', { orderId: id, status });
    } catch { /* socket not initialized in tests — safe to ignore */ }

    // If confirmed, enqueue the video delivery job
    if (status === 'CONFIRMED') {
      await videoDeliveryQueue.add(
        'deliver-videos',
        {
          orderId: order.id,
          userId: order.user.id,
          userTelegramId: order.user.telegramId.toString(),
          category: order.category,
          videoCount: order.videoCount,
        },
        {
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
        }
      );
      console.log(`[Admin] Enqueued video delivery for order: ${order.id}`);
    }

    res.json({
      success: true,
      message: isStarsRefundPath
        ? 'Order rejected and Stars refund issued successfully'
        : `Order ${status.toLowerCase()} successfully`,
      data: { id: updatedOrder.id, status: updatedOrder.status },
    });
  } catch (error) {
    console.error('[updateOrderStatus]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};


// ─── Confirm all PENDING orders sharing the same receipt URL ─────────────────
// PATCH /admin/orders/confirm-by-receipt   body: { receiptUrl: string }
export const confirmOrdersByReceipt = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { receiptUrl } = req.body as { receiptUrl: string };
    if (!receiptUrl) {
      res.status(400).json({ success: false, message: 'receiptUrl is required' });
      return;
    }

    const orders = await prisma.order.findMany({
      where: { receiptUrl, status: 'PENDING' },
      include: { user: { select: { id: true, telegramId: true } } },
    });

    if (orders.length === 0) {
      res.status(404).json({ success: false, message: 'No pending orders found for this receipt' });
      return;
    }

    const confirmed: string[] = [];
    for (const order of orders) {
      await prisma.order.update({
        where: { id: order.id },
        data: { status: 'CONFIRMED', confirmedAt: new Date() },
      });
      await videoDeliveryQueue.add(
        'deliver-videos',
        {
          orderId: order.id,
          userId: order.user.id,
          userTelegramId: order.user.telegramId.toString(),
          category: order.category,
          videoCount: order.videoCount,
        },
        { attempts: 3, backoff: { type: 'exponential', delay: 5000 } }
      );
      confirmed.push(order.id);
    }

    res.json({
      success: true,
      message: `${confirmed.length} order(s) confirmed and queued for delivery`,
      data: { confirmed },
    });
  } catch (error) {
    console.error('[confirmOrdersByReceipt]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Get order delivery progress ──────────────────────────────────────────
export const getOrderProgress = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);

    const order = await prisma.order.findUnique({
      where: { id },
      include: { _count: { select: { videoDeliveries: true } } },
    });

    if (!order) {
      res.status(404).json({ success: false, message: 'Order not found' });
      return;
    }

    const delivered = order._count.videoDeliveries;

    res.json({
      success: true,
      data: {
        orderId: order.id,
        status: order.status,
        total: order.videoCount,
        delivered,
        remaining: order.videoCount - delivered,
        percentComplete: Math.round((delivered / order.videoCount) * 100),
      },
    });
  } catch (error) {
    console.error('[getOrderProgress]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Update user role (promote / demote) ──────────────────────────────────
export const updateUserRole = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const targetId = String(req.params.id);
    const { role, adminRole } = req.body as { role: 'ADMIN' | 'USER', adminRole?: string | null };

    if (!['ADMIN', 'USER'].includes(role)) {
      res.status(400).json({ success: false, message: 'Role must be ADMIN or USER' });
      return;
    }

    // Prevent self-demotion
    if (req.user?.id === targetId && role === 'USER') {
      res.status(400).json({ success: false, message: 'You cannot remove your own admin role' });
      return;
    }

    // ── Protect SUPER_ADMIN — only @buddyseller keeps that role ──────────────
    // Nobody can be promoted to SUPER_ADMIN through this API endpoint.
    const VALID_ADMIN_ROLES = ['ORDER_MANAGER', 'UPLOADER', 'CONTENT_MANAGER'];
    if (adminRole === 'SUPER_ADMIN') {
      res.status(403).json({ success: false, message: 'SUPER_ADMIN cannot be assigned via the dashboard. Only @buddyseller holds that role.' });
      return;
    }
    if (role === 'ADMIN' && adminRole && !VALID_ADMIN_ROLES.includes(adminRole)) {
      res.status(400).json({ success: false, message: `Invalid adminRole. Must be one of: ${VALID_ADMIN_ROLES.join(', ')}` });
      return;
    }

    const dataToUpdate: any = { role, tokenVersion: { increment: 1 } };
    if (role === 'USER') {
      dataToUpdate.adminRole = null;
    } else if (adminRole !== undefined) {
      dataToUpdate.adminRole = adminRole;
    }

    const user = await prisma.user.update({
      where: { id: targetId },
      data: dataToUpdate,
      select: { id: true, telegramId: true, telegramUsername: true, firstName: true, role: true, adminRole: true, isBanned: true },
    });

    // Notify user via Telegram
    try {
      const frontendUrl = process.env.FRONTEND_URL ? process.env.FRONTEND_URL.split(',')[0] : 'https://tgbuddy.store';
      const msg = role === 'ADMIN' 
        ? `🚀 *Congratulations!* You have been promoted to an **Administrator** on [BuddyStore](${frontendUrl}).`
        : "ℹ️ Your administrative privileges have been removed. You are now a standard User.";
      await mainBot.api.sendMessage(user.telegramId.toString(), msg, { parse_mode: 'Markdown' });
    } catch (e) {
      console.warn(`[updateUserRole Telegram Notify] Failed for user ${user.telegramId}:`, e);
    }

    res.json({
      success: true,
      message: `${user.firstName} is now ${role === 'ADMIN' ? 'an Admin' : 'a regular User'}`,
      data: {
        ...user,
        telegramId: user.telegramId.toString(),
      },
    });
  } catch (error) {
    console.error('[updateUserRole]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Ban / Unban user ──────────────────────────────────────────────────────
export const banUser = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const targetId = String(req.params.id);
    const { banned } = req.body as { banned: boolean };

    // Prevent self-ban
    if (req.user?.id === targetId) {
      res.status(400).json({ success: false, message: 'You cannot ban yourself' });
      return;
    }

    const user = await prisma.user.update({
      where: { id: targetId },
      data: {
        isBanned: banned,
        bannedAt: banned ? new Date() : null,
        // Increment tokenVersion when banning → instantly invalidates their active JWT
        ...(banned && { tokenVersion: { increment: 1 } }),
      },
      select: { id: true, telegramId: true, firstName: true, isBanned: true, bannedAt: true },
    });

    // Notify user via Telegram
    try {
      const msg = banned
        ? "🚫 *Account Restricted.* Your account has been suspended by an administrator. If you believe this is a mistake, please contact support."
        : "✅ *Account Restored.* Your account restrictions have been lifted. Welcome back!";
      await mainBot.api.sendMessage(user.telegramId.toString(), msg, { parse_mode: 'Markdown' });
    } catch (e) {
      console.warn(`[banUser Telegram Notify] Failed for user ${user.telegramId}:`, e);
    }

    res.json({
      success: true,
      message: `${user.firstName} has been ${banned ? 'banned' : 'unbanned'}`,
      data: {
        ...user,
        telegramId: user.telegramId.toString(),
      },
    });
  } catch (error) {
    console.error('[banUser]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Delete user (cascade) ─────────────────────────────────────────────────
export const deleteUser = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const targetId = String(req.params.id);

    // Prevent self-deletion
    if (req.user?.id === targetId) {
      res.status(400).json({ success: false, message: 'You cannot delete your own account' });
      return;
    }

    const user = await prisma.user.findUnique({ where: { id: targetId } });
    if (!user) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }

    // Delete cascade: videoDeliveries → videoDeliveryJobs → botVerifyTokens → orders → user
    await prisma.videoDelivery.deleteMany({ where: { userId: targetId } });
    await prisma.videoDeliveryJob.deleteMany({ where: { userId: targetId } });
    await prisma.botVerifyToken.deleteMany({ where: { userId: targetId } });
    // Orders reference videoDeliveries already deleted; delete orders next
    await prisma.order.deleteMany({ where: { userId: targetId } });
    await prisma.user.delete({ where: { id: targetId } });

    res.json({ success: true, message: `User "${user.firstName}" deleted successfully` });
  } catch (error) {
    console.error('[deleteUser]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Get orders for a specific user ────────────────────────────────────────
export const getUserOrders = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const targetId = String(req.params.id);

    const user = await prisma.user.findUnique({
      where: { id: targetId },
      select: { id: true, firstName: true, lastName: true, telegramUsername: true, photoUrl: true },
    });
    if (!user) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }

    const orders = await prisma.order.findMany({
      where: { userId: targetId },
      include: { _count: { select: { videoDeliveries: true } } },
      orderBy: { createdAt: 'desc' },
    });

    res.json({
      success: true,
      data: {
        user: { ...user, photoUrl: await resolveTgFileUrl(user.photoUrl || null, user.id) },
        orders: orders.map(o => ({
          id: o.id,
          category: o.category,
          videoCount: o.videoCount,
          delivered: o._count.videoDeliveries,
          status: o.status,
          priceAmount: o.priceAmount,
          paymentMethod: o.paymentMethod,
          receiptUrl: o.receiptUrl,
          createdAt: o.createdAt,
          confirmedAt: o.confirmedAt,
        })),
      },
    });
  } catch (error) {
    console.error('[getUserOrders]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Broadcast Message ──────────────────────────────────────────────────
export const broadcastMessage = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { message, audience } = req.body as { message: string; audience?: string };
    const mediaFile = req.file;
    
    if (!message || message.trim() === '') {
      res.status(400).json({ success: false, message: 'Message is required' });
      return;
    }
    
    let mediaUrl: string | undefined;
    let mediaType: string | undefined;

    if (mediaFile) {
      const upload = await uploadMedia(mediaFile.buffer, mediaFile.originalname);
      mediaUrl = upload.url;
      mediaType = upload.type;
    }

    // Identify total audience count immediately for the record
    const whereClause: any = { isBanned: false };
    if (audience === 'ADMINS') whereClause.role = 'ADMIN';
    else if (audience === 'USERS') whereClause.role = 'USER';
    else if (audience === 'BANNED') whereClause.isBanned = true;
    else if (audience === 'ALL') { delete whereClause.isBanned; }

    const totalUsers = await prisma.user.count({ where: whereClause });

    const broadcast = await prisma.broadcast.create({
      data: {
        message,
        audience: audience || 'ALL',
        mediaUrl,
        mediaType,
        totalUsers,
        status: 'PENDING'
      }
    });
    
    res.json({ 
      success: true, 
      message: 'Broadcast initiated! Sending in background...',
      data: broadcast 
    });
  } catch (error) {
    console.error('[broadcastMessage]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

/**
 * Fetch history of all broadcasts
 */
export const getBroadcasts = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const broadcasts = await prisma.broadcast.findMany({
      orderBy: { createdAt: 'desc' },
      take: 20
    });
    res.json({ success: true, data: broadcasts });
  } catch (err) {
    console.error('[getBroadcasts]', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

/**
 * Fetch real-time progress for a specific broadcast
 */
export const getBroadcastStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const broadcast = await prisma.broadcast.findUnique({ 
      where: { id: String(id) } 
    });
    if (!broadcast) {
      res.status(404).json({ success: false, message: 'Broadcast not found' });
      return;
    }
    res.json({ success: true, data: broadcast });
  } catch (err) {
    console.error('[getBroadcastStatus]', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Send Direct Message ────────────────────────────────────────────────
export const messageUser = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const targetId = String(req.params.id);
    const { message } = req.body as { message: string };
    const mediaFile = req.file;
    
    if (!message || message.trim() === '') {
      res.status(400).json({ success: false, message: 'Message is required' });
      return;
    }
    
    const user = await prisma.user.findUnique({
      where: { id: targetId },
      select: { telegramId: true, firstName: true }
    });
    
    if (!user) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }
    
    if (mediaFile) {
      const inputFile = new InputFile(mediaFile.buffer, mediaFile.originalname);
      if (mediaFile.mimetype.startsWith('image/')) {
        await mainBot.api.sendPhoto(user.telegramId.toString(), inputFile, { caption: message, parse_mode: 'HTML' });
      } else if (mediaFile.mimetype.startsWith('video/')) {
        await mainBot.api.sendVideo(user.telegramId.toString(), inputFile, { caption: message, parse_mode: 'HTML' });
      } else {
        await mainBot.api.sendDocument(user.telegramId.toString(), inputFile, { caption: message, parse_mode: 'HTML' });
      }
    } else {
      await mainBot.api.sendMessage(user.telegramId.toString(), message, { parse_mode: 'HTML' });
    }
    
    res.json({ success: true, message: `Message sent to ${user.firstName}` });
  } catch (error) {
    console.error('[messageUser]', error);
    if ((error as any).description?.includes('bot was blocked')) {
      res.status(400).json({ success: false, message: 'User blocked the bot. Cannot send message.' });
      return;
    }
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Create Gift Order ──────────────────────────────────────────────────
export const createGiftOrder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const targetId = String(req.params.id);
    const { category, videoCount } = req.body as { category: string; videoCount: number };
    
    if (!category || !videoCount || videoCount <= 0) {
      res.status(400).json({ success: false, message: 'Invalid category or videoCount' });
      return;
    }
    
    const user = await prisma.user.findUnique({
      where: { id: targetId },
      select: { id: true, telegramId: true, firstName: true }
    });
    
    if (!user) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }
    
    const bot = await prisma.bot.findUnique({ where: { category: category as any } });
    if (!bot) {
      res.status(404).json({ success: false, message: `Bot platform not found for category ${category}` });
      return;
    }
    
    const order = await prisma.order.create({
      data: {
        userId: user.id,
        botId: bot.id,
        category: category as any,
        videoCount: videoCount,
        priceAmount: 0,
        receiptUrl: 'GIFT_PACKAGE',
        status: 'CONFIRMED',
        confirmedAt: new Date()
      }
    });
    
    await videoDeliveryQueue.add(
      'deliver-videos',
      {
        orderId: order.id,
        userId: user.id,
        userTelegramId: user.telegramId.toString(),
        category: order.category,
        videoCount: order.videoCount,
      },
      {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
      }
    );
    
    res.json({ success: true, message: `Gift package of ${videoCount} videos (${category}) sent to ${user.firstName}` });
  } catch (error) {
    console.error('[createGiftOrder]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};
// 💰 Get User Category Limits (Admin view) 💰
export const getUserCategoryLimits = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = String(req.params.id);
    const { category } = req.query;

    if (!category) {
      res.status(400).json({ success: false, message: 'Category is required' });
      return;
    }
    const categoryStr = String(category);

    const bot = await prisma.bot.findUnique({ where: { category: categoryStr } });
    if (!bot) {
      res.status(404).json({ success: false, message: 'No bot configured for this category' });
      return;
    }

    const [totalVideos, alreadyReceived] = await Promise.all([
      prisma.videos.count({
        where: { category: categoryStr },
      }),
      prisma.videoDelivery.count({
        where: {
          userId: userId,
          video: { category: categoryStr },
        },
      }),
    ]);

    const availableVideos = Math.max(0, totalVideos - alreadyReceived);

    res.json({
      success: true,
      data: {
        available: availableVideos,
        min: bot.minVideoCount,
        max: availableVideos,
        totalInBot: bot.totalVideos,
        alreadyReceived,
        pricePerVideo: bot.pricePerVideo,
      },
    });
  } catch (error) {
    console.error('[getUserCategoryLimits]', error);
    res.status(500).json({ success: false, message: 'Server error fetching user category limits' });
  }
};


// ─── Admin Place Order (on behalf of a user) ──────────────────────────────
export const adminPlaceOrder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const targetId = String(req.params.id);
    const { items, amountCollected, note } = req.body as {
      items: { category: string; videoCount: number; price: number }[];
      amountCollected: number;
      note?: string;
    };

    if (!items || !Array.isArray(items) || items.length === 0) {
      res.status(400).json({ success: false, message: 'Cart items are required' });
      return;
    }
    if (amountCollected === undefined || amountCollected < 0) {
      res.status(400).json({ success: false, message: 'amountCollected is required' });
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: targetId },
      select: { id: true, telegramId: true, firstName: true },
    });
    if (!user) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }

    // Fetch bots for all categories in items
    const categories = items.map(i => i.category);
    const bots = await prisma.bot.findMany({
      where: { category: { in: categories as any } }
    });
    const botMap = new Map(bots.map(b => [b.category, b]));

    // Validate all items have valid bots
    for (const item of items) {
      if (!botMap.has(item.category as any)) {
        res.status(400).json({ success: false, message: `Bot platform not found for category ${item.category}` });
        return;
      }
    }

    // Prepare DB operations
    const dbOps = [];
    const createdOrders: any[] = [];
    
    // Create one wallet transaction for the total collected
    dbOps.push(
      prisma.walletTransaction.create({
        data: {
          userId: user.id,
          amount: amountCollected,
          type: 'ADMIN_MANUAL',
          description: note
            ? `Admin manual order (${items.length} items) — ${note}`
            : `Admin manual order (${items.length} items)`,
        },
      })
    );

    // Create an order for each item
    for (const item of items) {
      const bot = botMap.get(item.category as any)!;
      dbOps.push(
        prisma.order.create({
          data: {
            userId: user.id,
            botId: bot.id,
            category: item.category as any,
            videoCount: item.videoCount,
            priceAmount: item.price,
            receiptUrl: 'ADMIN_MANUAL',
            status: 'CONFIRMED',
            confirmedAt: new Date(),
          },
        })
      );
    }

    // Execute transaction
    const results = await prisma.$transaction(dbOps);
    
    // The first result is the wallet transaction, the rest are orders
    const orders = results.slice(1) as any[];

    // Queue video delivery for each order
    for (const order of orders) {
      await videoDeliveryQueue.add(
        'deliver-videos',
        {
          orderId: order.id,
          userId: user.id,
          userTelegramId: user.telegramId.toString(),
          category: order.category,
          videoCount: order.videoCount,
        },
        {
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
        }
      );
    }

    // Notify user via Telegram
    try {
      const totalVideos = items.reduce((sum, item) => sum + item.videoCount, 0);
      await mainBot.api.sendMessage(
        Number(user.telegramId),
        `🎬 *Order Placed!*\n\nAn admin has manually processed your order for *${totalVideos} videos* across ${items.length} package(s).\n\nVideos will be delivered here shortly. Stay tuned! 🚀`,
        { parse_mode: 'Markdown' }
      );
    } catch (tgErr) {
      console.warn('[adminPlaceOrder] Telegram notify failed:', tgErr);
    }

    res.json({
      success: true,
      message: `Orders placed successfully for ${user.firstName}.`,
    });
  } catch (error) {
    console.error('[adminPlaceOrder]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};


// ─── Analytics ────────────────────────────────────────────────────────────
export const getAnalytics = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const now = new Date();
    const fourteenDaysAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
    const sevenDaysAgo    = new Date(now.getTime() -  7 * 24 * 60 * 60 * 1000);
    const thirtyDaysAgo   = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const todayStart      = new Date(now); todayStart.setHours(0, 0, 0, 0);

    // ── All aggregations pushed to Postgres — no full table scan in Node.js ──

    const [
      dailyRevenueRaw,
      statusBreakdownRaw,
      categoryBreakdownRaw,
      totalRevenueRaw,
      weeklyCountRaw,
      paymentMethodRaw,
      userStatsRaw,
      signupTrendRaw,
      topSpendersRaw,
      topVideoBuyersRaw,
      deliveryHealthRaw,
      badgeStatsRaw,
      todayRaw,
    ] = await Promise.all([

      // 1. Daily revenue for the last 14 days
      prisma.$queryRaw<{ date: string; revenue: number; orders: bigint }[]>`
        SELECT
          TO_CHAR("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
          COALESCE(SUM("priceAmount"), 0)::float                 AS revenue,
          COUNT(*)                                               AS orders
        FROM orders
        WHERE status != 'REJECTED'
          AND "createdAt" >= ${fourteenDaysAgo}
        GROUP BY date
        ORDER BY date ASC
      `,

      // 2. Status breakdown
      prisma.order.groupBy({ by: ['status'], _count: { id: true } }),

      // 3. Category breakdown
      prisma.$queryRaw<{ category: string; orders: bigint; revenue: number; videos: bigint }[]>`
        SELECT
          category,
          COUNT(*)                                                                              AS orders,
          COALESCE(SUM(CASE WHEN status != 'REJECTED' THEN "priceAmount" ELSE 0 END), 0)::float AS revenue,
          COALESCE(SUM("videoCount"), 0)                                                        AS videos
        FROM orders
        GROUP BY category
        ORDER BY revenue DESC
      `,

      // 4. Total revenue + batch counts
      prisma.$queryRaw<{ total_revenue: number; active_batches: bigint; completed_batches: bigint; revenue_batches: bigint }[]>`
        SELECT
          COALESCE(SUM(CASE WHEN status IN ('CONFIRMED','DELIVERING','COMPLETED') THEN "priceAmount" ELSE 0 END), 0)::float AS total_revenue,
          COUNT(DISTINCT CASE WHEN status != 'REJECTED' THEN CONCAT(COALESCE("receiptUrl",'no-receipt'), '_', FLOOR(EXTRACT(EPOCH FROM "createdAt")/5)::text) END) AS active_batches,
          COUNT(DISTINCT CASE WHEN status = 'COMPLETED' THEN CONCAT(COALESCE("receiptUrl",'no-receipt'), '_', FLOOR(EXTRACT(EPOCH FROM "createdAt")/5)::text) END) AS completed_batches,
          COUNT(DISTINCT CASE WHEN status IN ('CONFIRMED','DELIVERING','COMPLETED') THEN CONCAT(COALESCE("receiptUrl",'no-receipt'), '_', FLOOR(EXTRACT(EPOCH FROM "createdAt")/5)::text) END) AS revenue_batches
        FROM orders
      `,

      // 5. Weekly batch count
      prisma.$queryRaw<{ weekly_batches: bigint }[]>`
        SELECT COUNT(DISTINCT CONCAT(COALESCE("receiptUrl",'no-receipt'), '_', FLOOR(EXTRACT(EPOCH FROM "createdAt")/5)::text)) AS weekly_batches
        FROM orders
        WHERE status != 'REJECTED' AND "createdAt" >= ${sevenDaysAgo}
      `,

      // 6. Payment method breakdown
      prisma.$queryRaw<{ method: string; count: bigint; revenue: number }[]>`
        SELECT
          "paymentMethod"                                                                        AS method,
          COUNT(*)                                                                              AS count,
          COALESCE(SUM(CASE WHEN status != 'REJECTED' THEN "priceAmount" ELSE 0 END), 0)::float AS revenue
        FROM orders
        GROUP BY "paymentMethod"
        ORDER BY count DESC
      `,

      // 7. User stats: total, active (ordered in 30d), badge holders
      prisma.$queryRaw<{ total_users: bigint; active_users: bigint; badge_holders: bigint }[]>`
        SELECT
          (SELECT COUNT(*) FROM users)                                                  AS total_users,
          (SELECT COUNT(DISTINCT "userId") FROM orders WHERE "createdAt" >= ${thirtyDaysAgo}) AS active_users,
          (SELECT COUNT(*) FROM super_badges WHERE status = 'ACTIVE')                  AS badge_holders
      `,

      // 8. New signups per day — last 14 days
      prisma.$queryRaw<{ date: string; signups: bigint }[]>`
        SELECT
          TO_CHAR("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
          COUNT(*) AS signups
        FROM users
        WHERE "createdAt" >= ${fourteenDaysAgo}
        GROUP BY date
        ORDER BY date ASC
      `,

      // 9. Top 10 spenders
      prisma.$queryRaw<{ userId: string; username: string; firstName: string; totalSpent: number; orderCount: bigint }[]>`
        SELECT
          o."userId",
          u."telegramUsername" AS username,
          u."firstName",
          COALESCE(SUM(CASE WHEN o.status != 'REJECTED' THEN o."priceAmount" ELSE 0 END), 0)::float AS "totalSpent",
          COUNT(*) AS "orderCount"
        FROM orders o
        JOIN users u ON u.id = o."userId"
        GROUP BY o."userId", u."telegramUsername", u."firstName"
        ORDER BY "totalSpent" DESC
        LIMIT 10
      `,

      // 10. Top 10 video buyers
      prisma.$queryRaw<{ userId: string; username: string; firstName: string; totalVideos: bigint; orderCount: bigint }[]>`
        SELECT
          o."userId",
          u."telegramUsername" AS username,
          u."firstName",
          COALESCE(SUM(o."videoCount"), 0) AS "totalVideos",
          COUNT(*) AS "orderCount"
        FROM orders o
        JOIN users u ON u.id = o."userId"
        WHERE o.status != 'REJECTED'
        GROUP BY o."userId", u."telegramUsername", u."firstName"
        ORDER BY "totalVideos" DESC
        LIMIT 10
      `,

      // 11. Delivery job health
      prisma.$queryRaw<{ status: string; count: bigint }[]>`
        SELECT status, COUNT(*) AS count
        FROM video_delivery_jobs
        GROUP BY status
      `,

      // 12. Super Badge stats: active count, total revenue, plan distribution
      prisma.$queryRaw<{ plan_name: string; count: bigint; revenue: number }[]>`
        SELECT
          p.name AS plan_name,
          COUNT(b.id) AS count,
          COALESCE(SUM(p.price), 0)::float AS revenue
        FROM super_badges b
        JOIN super_badge_plans p ON p.id = b."planId"
        WHERE b.status = 'ACTIVE'
        GROUP BY p.name, p."durationDays"
        ORDER BY p."durationDays" ASC
      `,

      // 13. Today's revenue + orders
      prisma.$queryRaw<{ today_revenue: number; today_orders: bigint }[]>`
        SELECT
          COALESCE(SUM(CASE WHEN status != 'REJECTED' THEN "priceAmount" ELSE 0 END), 0)::float AS today_revenue,
          COUNT(*) AS today_orders
        FROM orders
        WHERE "createdAt" >= ${todayStart}
      `,
    ]);

    // ── Shape responses ───────────────────────────────────────────────────────

    // Daily revenue (14-day, fill gaps)
    const dailyMap: Record<string, { revenue: number; orders: number }> = {};
    for (const row of dailyRevenueRaw) {
      dailyMap[row.date] = { revenue: Number(row.revenue), orders: Number(row.orders) };
    }
    const dailyRevenue = Array.from({ length: 14 }, (_, i) => {
      const d = new Date(now); d.setDate(d.getDate() - (13 - i));
      const dateStr = d.toISOString().slice(0, 10);
      return { date: dateStr, ...(dailyMap[dateStr] ?? { revenue: 0, orders: 0 }) };
    });

    const statusBreakdown: Record<string, number> = {};
    for (const row of statusBreakdownRaw) statusBreakdown[row.status] = row._count.id;

    const categoryBreakdown = categoryBreakdownRaw.map(r => ({
      category: r.category,
      orders:   Number(r.orders),
      revenue:  Number(r.revenue),
      videos:   Number(r.videos),
    }));

    const stats            = totalRevenueRaw[0];
    const totalRevenue     = Number(stats?.total_revenue ?? 0);
    const activeBatches    = Number(stats?.active_batches    ?? 0);
    const completedBatches = Number(stats?.completed_batches ?? 0);
    const revenueBatches   = Number(stats?.revenue_batches   ?? 0);
    const weeklyOrders     = Number(weeklyCountRaw[0]?.weekly_batches ?? 0);

    const paymentMethods = paymentMethodRaw.map(r => ({
      method:  r.method,
      count:   Number(r.count),
      revenue: Number(r.revenue),
    }));

    const userRow   = userStatsRaw[0];
    const userStats = {
      totalUsers:   Number(userRow?.total_users   ?? 0),
      activeUsers:  Number(userRow?.active_users  ?? 0),
      badgeHolders: Number(userRow?.badge_holders ?? 0),
    };

    // Signup trend (14-day, fill gaps)
    const signupMap: Record<string, number> = {};
    for (const row of signupTrendRaw) signupMap[row.date] = Number(row.signups);
    const signupTrend = Array.from({ length: 14 }, (_, i) => {
      const d = new Date(now); d.setDate(d.getDate() - (13 - i));
      const dateStr = d.toISOString().slice(0, 10);
      return { date: dateStr, signups: signupMap[dateStr] ?? 0 };
    });

    const topSpenders = topSpendersRaw.map(r => ({
      userId:     r.userId,
      username:   r.username,
      firstName:  r.firstName,
      totalSpent: Number(r.totalSpent),
      orderCount: Number(r.orderCount),
    }));

    const topVideoBuyers = topVideoBuyersRaw.map(r => ({
      userId:      r.userId,
      username:    r.username,
      firstName:   r.firstName,
      totalVideos: Number(r.totalVideos),
      orderCount:  Number(r.orderCount),
    }));

    const deliveryHealth: Record<string, number> = {};
    for (const row of deliveryHealthRaw) deliveryHealth[row.status] = Number(row.count);
    const totalJobs     = Object.values(deliveryHealth).reduce((a, b) => a + b, 0);
    const completedJobs = deliveryHealth['COMPLETED'] ?? 0;

    const badgePlans = badgeStatsRaw.map(r => ({
      planName: r.plan_name,
      count:    Number(r.count),
      revenue:  Number(r.revenue),
    }));
    const totalBadgeRevenue = badgePlans.reduce((s, r) => s + r.revenue, 0);

    const todayRow    = todayRaw[0];
    const todayStats  = {
      revenue: Number(todayRow?.today_revenue ?? 0),
      orders:  Number(todayRow?.today_orders  ?? 0),
    };

    res.json({
      success: true,
      data: {
        dailyRevenue,
        statusBreakdown,
        categoryBreakdown,
        topStats: {
          totalRevenue,
          totalOrders:    activeBatches,
          avgOrderValue:  revenueBatches ? Math.round(totalRevenue / revenueBatches) : 0,
          completionRate: activeBatches  ? Math.round((completedBatches / activeBatches) * 100) : 0,
          weeklyOrders,
        },
        paymentMethods,
        userStats,
        signupTrend,
        topSpenders,
        topVideoBuyers,
        deliveryHealth: {
          ...deliveryHealth,
          successRate: totalJobs ? Math.round((completedJobs / totalJobs) * 100) : 0,
          totalJobs,
        },
        badgeStats: {
          plans:        badgePlans,
          totalRevenue: totalBadgeRevenue,
          activeHolders: userStats.badgeHolders,
        },
        todayStats,
      },
    });
  } catch (error) {
    console.error('[getAnalytics]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Delete a single order ───────────────────────────────────────────────────
export const deleteOrder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    
    // The frontend passes either an order ID or a receiptUrl if it's a batch.
    // We want to delete all orders that match either the direct ID or the receiptUrl
    const ordersToDelete = await prisma.order.findMany({
      where: {
        OR: [{ id: id as string }, { receiptUrl: id as string }],
      },
      select: { id: true },
    });

    const orderIds = ordersToDelete.map(o => o.id);
    if (orderIds.length === 0) {
      res.status(404).json({ success: false, message: 'Order not found' });
      return;
    }

    await prisma.videoDelivery.deleteMany({
      where: { orderId: { in: orderIds } },
    });

    await prisma.videoDeliveryJob.deleteMany({
      where: { orderId: { in: orderIds } },
    });
    
    await prisma.order.deleteMany({
      where: { id: { in: orderIds } },
    });

    res.json({ success: true, message: 'Order(s) deleted successfully.' });
  } catch (error) {
    console.error('[deleteOrder]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Delete all orders (admin test cleanup) ────────────────────────────────
export const deleteAllOrders = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    await prisma.videoDelivery.deleteMany({});
    await prisma.videoDeliveryJob.deleteMany({});
    const { count } = await prisma.order.deleteMany({});
    res.json({ success: true, message: `Deleted ${count} orders and all related deliveries.`, data: { count } });
  } catch (error) {
    console.error('[deleteAllOrders]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};


// ═══════════════════════════════════════════════════════════════════════════════
// ─── Special Bot Admin Endpoints ───────────────────────────────────────────────
// ═══════════════════════════════════════════════════════════════════════════════

// GET /admin/special-collections
export const getSpecialCollections = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const collections = await prisma.specialCollection.findMany({
      include: { _count: { select: { videos: true } } },
      orderBy: [
        { order: 'desc' },
        { createdAt: 'desc' }
      ],
    });

    // Count images per collection in a single query
    const imageCounts = await prisma.specialVideo.groupBy({
      by: ['collectionId'],
      where: { mediaType: 'image' },
      _count: { id: true },
    });
    const imageCountMap = new Map(imageCounts.map((r: any) => [r.collectionId, r._count.id]));

    res.json({
      success: true,
      data: collections.map((c: any) => ({
        id: c.id,
        slug: c.slug,
        title: c.title,
        keywords: c.keywords,
        banner: c.banner,
        trendingTag: c.trendingTag,
        order: c.order,
        collectionMode: c.collectionMode,
        totalVideos: c._count.videos,
        totalImages: imageCountMap.get(c.id) ?? 0,
        createdAt: c.createdAt,
      })),
    });
  } catch (error) {
    console.error('[getSpecialCollections]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};


// POST /admin/special-collections  { slug, title, description? }
export const createSpecialCollection = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { slug, title, keywords, trendingTag, order } = req.body as { 
      slug: string; 
      title: string; 
      keywords?: string; 
      trendingTag?: string;
      order?: string | number;
    };

    if (!slug || !title) {
      res.status(400).json({ success: false, message: 'slug and title are required' });
      return;
    }

    // Validate slug format
    if (!/^[a-z0-9_]+$/.test(slug)) {
      res.status(400).json({ success: false, message: 'slug must be lowercase letters, numbers, and underscores only' });
      return;
    }

    let bannerUrl = null;
    if (req.file) {
      const ext = req.file.originalname.split('.').pop();
      const filename = `special-${slug}-${Date.now()}`;
      bannerUrl = await uploadBanner(req.file.buffer, filename);
    }

    const collection = await prisma.specialCollection.create({
      data: {
        slug,
        title,
        keywords,
        banner: bannerUrl,
        trendingTag: trendingTag || "Trending",
        order: order ? parseInt(String(order), 10) : 0,
      },
    });

    // Broadcast a new trending video notification
    await dispatchNotification(
      null,
      'new_trending',
      `Trending: ${title}`,
      `A new trending video collection has just been added. Check it out now!`
    );

    res.status(201).json({ success: true, data: collection });
  } catch (error: any) {
    if (error?.code === 'P2002') {
      res.status(409).json({ success: false, message: 'A collection with this slug already exists' });
      return;
    }
    console.error('[createSpecialCollection]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// PATCH /admin/special-collections/:id  { title?, description?, trendingTag? }
export const updateSpecialCollection = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const { title, keywords, trendingTag, order } = req.body as { 
      title?: string; 
      keywords?: string; 
      trendingTag?: string; 
      order?: string | number;
    };
    
    const existing = await prisma.specialCollection.findUnique({ where: { id } });
    if (!existing) {
      res.status(404).json({ success: false, message: 'Collection not found' });
      return;
    }

    const data: any = {};
    if (title) data.title = title;
    if (keywords !== undefined) data.keywords = keywords;
    if (trendingTag) data.trendingTag = trendingTag;
    if (order !== undefined) data.order = parseInt(String(order), 10);
    if ((req.body as any).badgeOnly !== undefined) data.badgeOnly = Boolean((req.body as any).badgeOnly);
    
    if (req.file) {
      const filename = `special-${existing.slug}-${Date.now()}`;
      data.banner = await uploadBanner(req.file.buffer, filename);
    }

    const collection = await prisma.specialCollection.update({
      where: { id },
      data,
    });

    res.json({ success: true, data: collection });
  } catch (error) {
    console.error('[updateSpecialCollection]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// PATCH /admin/special-collections/reorder  { updates: { id, order }[] }
export const reorderSpecialCollections = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { updates } = req.body as { updates: { id: string; order: number }[] };

    if (!Array.isArray(updates) || updates.length === 0) {
      res.status(400).json({ success: false, message: 'Updates array is required' });
      return;
    }

    await prisma.$transaction(
      updates.map((u) =>
        prisma.specialCollection.update({
          where: { id: u.id },
          data: { order: u.order },
        })
      )
    );

    res.json({ success: true, message: 'Collections reordered successfully' });
  } catch (error) {
    console.error('[reorderSpecialCollections]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// PATCH /admin/special-collections/:id/collection-mode  { enabled }
export const toggleSpecialCollectionMode = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const { enabled } = req.body;

    const collection = await prisma.specialCollection.update({
      where: { id },
      data: { collectionMode: Boolean(enabled) },
    });

    res.json({
      success: true,
      message: `Collection mode ${collection.collectionMode ? 'enabled' : 'disabled'} for "${collection.title}"`,
      data: { id: collection.id, collectionMode: collection.collectionMode },
    });
  } catch (error) {
    console.error('[toggleSpecialCollectionMode]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// PATCH /admin/special-collections/:id/badge-only  { enabled }
export const toggleSpecialCollectionBadgeOnly = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);
    const { enabled } = req.body;

    const collection = await prisma.specialCollection.update({
      where: { id },
      data: { badgeOnly: Boolean(enabled) },
    });

    res.json({
      success: true,
      message: `Badge-only ${collection.badgeOnly ? 'enabled' : 'disabled'} for "${collection.title}"`,
      data: { id: collection.id, badgeOnly: collection.badgeOnly },
    });
  } catch (error) {
    console.error('[toggleSpecialCollectionBadgeOnly]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// DELETE /admin/special-collections/:id/videos — clear all videos from a collection
export const clearSpecialCollectionVideos = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);

    const collection = await prisma.specialCollection.findUnique({ where: { id } });
    if (!collection) {
      res.status(404).json({ success: false, message: 'Collection not found' });
      return;
    }

    // Collect thumbnail URLs before deleting so we can clean up Cloudinary
    const videos = await prisma.specialVideo.findMany({
      where: { collectionId: id },
      select: { thumbnailUrl: true },
    });
    const thumbnailUrls = videos.map((v) => v.thumbnailUrl);

    const { count } = await prisma.specialVideo.deleteMany({ where: { collectionId: id } });

    await prisma.specialCollection.update({
      where: { id },
      data: { totalVideos: 0 },
    });

    // Fire-and-forget Cloudinary cleanup (non-blocking, non-fatal)
    deleteCloudinaryImages(thumbnailUrls).catch((err) =>
      console.error('[clearSpecialCollectionVideos] Cloudinary cleanup error:', err)
    );

    res.json({
      success: true,
      message: `Cleared ${count} video(s) from "${collection.title}"`,
      data: { deleted: count },
    });
  } catch (error) {
    console.error('[clearSpecialCollectionVideos]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// DELETE /admin/special-collections/:id — delete a whole collection
export const deleteSpecialCollection = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = String(req.params.id);

    // Collect thumbnail URLs + banner before deleting DB records
    const [videos, collection] = await Promise.all([
      prisma.specialVideo.findMany({
        where: { collectionId: id },
        select: { thumbnailUrl: true },
      }),
      prisma.specialCollection.findUnique({ where: { id }, select: { banner: true } }),
    ]);

    const cloudinaryUrls = [
      ...videos.map((v) => v.thumbnailUrl),
      collection?.banner,
    ];

    await prisma.specialVideo.deleteMany({ where: { collectionId: id } });
    await prisma.specialCollection.delete({ where: { id } });

    // Fire-and-forget Cloudinary cleanup (non-blocking, non-fatal)
    deleteCloudinaryImages(cloudinaryUrls).catch((err) =>
      console.error('[deleteSpecialCollection] Cloudinary cleanup error:', err)
    );

    res.json({ success: true, message: 'Collection deleted' });
  } catch (error) {
    console.error('[deleteSpecialCollection]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Send Advanced Gift ──────────────────────────────────────────────────
export const sendAdvancedGift = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { userIds, giftType, itemId, count } = req.body as {
      userIds: string[];
      giftType: 'CATEGORY' | 'SPECIAL' | 'PDF';
      itemId: string;
      count?: number;
    };

    if (!userIds || !Array.isArray(userIds) || userIds.length === 0) {
      res.status(400).json({ success: false, message: 'At least one user must be selected' });
      return;
    }

    if (!giftType || !itemId) {
      res.status(400).json({ success: false, message: 'giftType and itemId are required' });
      return;
    }

    const users = await prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, telegramId: true, firstName: true }
    });

    if (users.length === 0) {
      res.status(404).json({ success: false, message: 'No valid users found' });
      return;
    }

    if (giftType === 'CATEGORY') {
      const videoCount = count && count > 0 ? count : 20;
      const bot = await prisma.bot.findUnique({ where: { category: itemId as any } });
      if (!bot) {
        res.status(404).json({ success: false, message: `Bot platform not found for category ${itemId}` });
        return;
      }

      for (const u of users) {
        const order = await prisma.order.create({
          data: {
            userId: u.id,
            botId: bot.id,
            category: itemId as any,
            videoCount,
            priceAmount: 0,
            receiptUrl: 'GIFT_PACKAGE',
            status: 'CONFIRMED',
            confirmedAt: new Date()
          }
        });
        
        await videoDeliveryQueue.add(
          'deliver-videos',
          {
            orderId: order.id,
            userId: u.id,
            userTelegramId: u.telegramId.toString(),
            category: order.category,
            videoCount: order.videoCount,
          },
          { attempts: 3, backoff: { type: 'exponential', delay: 5000 } }
        );
      }
    } else if (giftType === 'SPECIAL') {
      const collection = await prisma.specialCollection.findUnique({ where: { id: itemId } });
      if (!collection) {
        res.status(404).json({ success: false, message: 'Special Collection not found' });
        return;
      }

      const specialVideos = await prisma.specialVideo.findMany({
        where: { collectionId: itemId },
        select: { fileId: true, mediaType: true },
      });

      if (specialVideos.length === 0) {
        res.status(400).json({ success: false, message: 'No videos currently available in this special collection.' });
        return;
      }

      // Send asynchronously without tracking in DB via traditional orders 
      // Iterate synchronously over users to avoid spamming the bot API
      (async () => {
        const botToUse = specialBot || mainBot;
        if (!specialBot) {
          console.warn('[Admin Gift] specialBot not initialized, falling back to mainBot');
        }
        
        for (const u of users) {
          try {
            await botToUse.api.sendMessage(u.telegramId.toString(), `🎁 *Gift from Admin!*\nEnjoy these videos from ${collection.title}!`, { parse_mode: 'Markdown' });
            for (let i = 0; i < specialVideos.length; i++) {
              try {
                const media = specialVideos[i];
                if ((media as any).mediaType === 'image') {
                  await botToUse.api.sendPhoto(u.telegramId.toString(), media.fileId);
                } else {
                  await botToUse.api.sendVideo(u.telegramId.toString(), media.fileId);
                }
                await new Promise(r => setTimeout(r, 100)); // Rate limit 10/sec safety
              } catch (videoErr: any) {
                const code = videoErr?.error_code;
                const desc = videoErr?.description || '';
                if (code === 403 || code === 400 || desc.includes('blocked') || desc.includes('deactivated')) {
                  console.warn(`[Admin Gift] User ${u.telegramId} blocked bot. Aborting special delivery.`);
                  break;
                }
                if (code === 429) {
                  const retry = videoErr?.parameters?.retry_after || 5;
                  console.warn(`[Admin Gift] Rate limited (429). Pausing ${retry}s.`);
                  await new Promise(r => setTimeout(r, retry * 1000));
                }
              }
            }
          } catch (e: any) {
            console.error(`[Admin Gift] Failed to send Special Collection to ${u.telegramId.toString()}:`, e?.message);
            if (e?.error_code === 429) {
              const retry = e?.parameters?.retry_after || 5;
              await new Promise(r => setTimeout(r, retry * 1000));
            }
          }
        }
      })();
    } else if (giftType === 'PDF') {
      const pdf = await prisma.freePdf.findUnique({ where: { id: itemId } });
      if (!pdf) {
        res.status(404).json({ success: false, message: 'Free PDF not found' });
        return;
      }

      (async () => {
        for (const u of users) {
          try {
            await mainBot.api.sendMessage(u.telegramId.toString(), `🎁 *Gift from Admin!*\nEnjoy this free PDF: ${pdf.title}`, { parse_mode: 'Markdown' });
            await mainBot.api.sendDocument(u.telegramId.toString(), pdf.fileUrl);
          } catch (e) {
            console.error(`[Admin Gift] Failed to send PDF to ${u.telegramId.toString()}:`, e);
          }
        }
      })();
    } else {
      res.status(400).json({ success: false, message: 'Invalid giftType' });
      return;
    }

    res.json({ success: true, message: `Gift successfully initiated for ${users.length} user(s)` });
  } catch (error) {
    console.error('[sendAdvancedGift]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};
// ─── Get Banned IPs ─────────────────────────────────────────────────────────────────
export const getBannedIps = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const bannedIps = await prisma.bannedIp.findMany({ orderBy: { createdAt: 'desc' } });
    res.json({ success: true, data: bannedIps });
  } catch (error) {
    console.error('[getBannedIps]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Add Banned IP ─────────────────────────────────────────────────────────────────
export const addBannedIp = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { ip, reason } = req.body as { ip: string; reason?: string };
    if (!ip || !ip.trim()) {
      res.status(400).json({ success: false, message: 'IP address is required' });
      return;
    }

    const banned = await prisma.bannedIp.upsert({
      where: { ip: ip.trim() },
      create: { ip: ip.trim(), reason: reason?.trim() ?? null, bannedBy: req.user?.id },
      update: { reason: reason?.trim() ?? null, bannedBy: req.user?.id },
    });

    res.json({ success: true, message: `IP ${banned.ip} has been banned`, data: banned });
  } catch (error) {
    console.error('[addBannedIp]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Remove Banned IP ────────────────────────────────────────────────────────────────
export const removeBannedIp = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const ip = decodeURIComponent(String(req.params.ip));

    // Find users associated with this IP to notify them before deletion
    const users = await prisma.user.findMany({
      where: { lastIpAddress: ip },
      select: { telegramId: true }
    });

    await prisma.bannedIp.delete({ where: { ip } });

    // Notify users via Telegram
    for (const u of users) {
      try {
        await mainBot.api.sendMessage(u.telegramId.toString(), `✅ *Security Update:* Your IP address restriction (\`${ip}\`) has been lifted. You can now use all services normally.`, { parse_mode: 'Markdown' });
      } catch (e) {
        console.warn(`[removeBannedIp Telegram Notify] Failed for user ${u.telegramId}:`, e);
      }
    }

    res.json({ success: true, message: `IP ${ip} has been unbanned` });
  } catch (error: any) {
    if (error?.code === 'P2025') {
      res.status(404).json({ success: false, message: 'IP not found in ban list' });
      return;
    }
    console.error('[removeBannedIp]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Ban user's IP (quick action from user row) ────────────────────────────────
export const banUserIp = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const targetId = String(req.params.id);
    const { reason } = req.body as { reason?: string };

    const user = await prisma.user.findUnique({
      where: { id: targetId },
      select: { id: true, telegramId: true, firstName: true, lastIpAddress: true },
    });

    if (!user) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }

    if (!user.lastIpAddress) {
      res.status(400).json({ success: false, message: 'No IP recorded for this user yet' });
      return;
    }

    const banned = await prisma.bannedIp.upsert({
      where: { ip: user.lastIpAddress },
      create: { ip: user.lastIpAddress, reason: reason ?? `Banned via user: ${user.firstName}`, bannedBy: req.user?.id },
      update: { reason: reason ?? `Banned via user: ${user.firstName}`, bannedBy: req.user?.id },
    });

    // Notify user via Telegram
    try {
      await mainBot.api.sendMessage(user.telegramId.toString(), "⚠️ *Security Alert:* Your current IP address has been flagged and restricted for security reasons. Please contact support.", { parse_mode: 'Markdown' });
    } catch (e) {
      console.warn(`[banUserIp Telegram Notify] Failed for user ${user.telegramId}:`, e);
    }

    res.json({ success: true, message: `IP ${banned.ip} (from ${user.firstName}) has been banned`, data: banned });
  } catch (error) {
    console.error('[banUserIp]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── God Mode: Generate impersonation token for a target user ────────────────
// POST /admin/users/:id/impersonate
// The admin's own token is never invalidated — the frontend saves it separately
// and restores it when "Exit God Mode" is clicked.
export const impersonateUser = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const targetId = String(req.params.id);
    const adminId  = req.user!.id;

    // Prevent self-impersonation (pointless but guard anyway)
    if (adminId === targetId) {
      res.status(400).json({ success: false, message: 'You cannot impersonate yourself' });
      return;
    }

    const target = await prisma.user.findUnique({
      where: { id: targetId },
      select: { id: true, telegramId: true, telegramUsername: true, firstName: true, lastName: true, role: true, isBanned: true, tokenVersion: true },
    });

    if (!target) {
      res.status(404).json({ success: false, message: 'User not found' });
      return;
    }

    // Safety: don't allow impersonating another admin (could be exploited)
    if (target.role === 'ADMIN') {
      res.status(403).json({ success: false, message: 'Cannot impersonate another admin account' });
      return;
    }

    if (target.isBanned) {
      res.status(400).json({ success: false, message: 'Cannot impersonate a banned user' });
      return;
    }

    // Issue a short-lived (2 h) impersonation token
    const impersonationToken = jwt.sign(
      { id: target.id, role: target.role, telegramUsername: target.telegramUsername, tokenVersion: target.tokenVersion },
      config.jwt.secret,
      { expiresIn: '2h' } as jwt.SignOptions
    );

    // Fix #8: Write a fully-typed audit log entry — every impersonation is permanently traceable.
    // Fire-and-forget — never let audit logging block or fail the response.
    const clientIp =
      (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() ??
      req.socket?.remoteAddress ?? 'unknown';

    prisma.auditLog.create({
      data: {
        action: AuditAction.IMPERSONATE,
        adminId,
        targetUserId: target.id,
        ip: clientIp,
        metadata: JSON.stringify({ targetUsername: target.telegramUsername }),
      },
    }).catch((e: unknown) => console.error('[GodMode] Audit log write failed:', e));

    console.log(`[GodMode] Admin ${adminId} is impersonating user ${target.id} (@${target.telegramUsername}) from IP ${clientIp}`);


    res.json({
      success: true,
      message: `God Mode activated — you are now logged in as ${target.firstName}`,
      data: {
        token: impersonationToken,
        user: {
          id: target.id,
          telegramId: target.telegramId?.toString() ?? null,
          telegramUsername: target.telegramUsername,
          firstName: target.firstName,
          lastName: target.lastName,
          role: target.role,
        },
      },
    });

  } catch (error) {
    console.error('[impersonateUser]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Settings Controller ──────────────────────────────────────────────────
export const adminGetSettings = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const settings = await prisma.setting.findMany();
    // Convert array of {key, value} to an object map
    const map: Record<string, string> = settings.reduce((acc: Record<string, string>, s: any) => ({ ...acc, [s.key]: s.value }), {});
    
    // Add defaults if they don't exist in DB yet
    if (!map['REFERRAL_REWARD_AMOUNT']) {
      map['REFERRAL_REWARD_AMOUNT'] = '300';
    }

    res.json({ success: true, data: map });
  } catch (error) {
    console.error('[adminGetSettings]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// GET /admin/payment-methods
export const adminGetPaymentMethods = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    res.json({ success: true, data: await getPaymentSettings() });
  } catch (error) {
    console.error('[adminGetPaymentMethods]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// PUT /admin/payment-methods  { ...PaymentSettings }
export const adminUpdatePaymentMethods = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const settings = normalizePaymentSettings(req.body);
    const errors = validatePaymentSettings(settings);
    if (errors.length > 0) {
      res.status(400).json({ success: false, message: errors[0], errors });
      return;
    }
    await savePaymentSettings(settings);
    res.json({ success: true, message: 'Payment methods saved', data: settings });
  } catch (error) {
    console.error('[adminUpdatePaymentMethods]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const adminUpdateSettings = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const updates = req.body as Record<string, string>;
    
    for (const [key, value] of Object.entries(updates)) {
      if (typeof value === 'string') {
        await prisma.setting.upsert({
          where: { key },
          update: { value },
          create: { key, value },
        });
      }
    }

    res.json({ success: true, message: 'Settings updated successfully' });
  } catch (error) {
    console.error('[adminUpdateSettings]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Affiliates Controller ───────────────────────────────────────────────
export const adminGetAffiliates = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const page  = Math.max(1, parseInt(String(req.query.page ?? '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? '50'), 10) || 50));
    const skip  = (page - 1) * limit;

    // We only care about users who HAVE referred others or have a referral code
    const baseQuery = {
      where: {
        OR: [
          { referredUsers: { some: {} } },
          { referralCode: { not: null } }
        ]
      }
    };

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        ...baseQuery,
        select: {
          id: true,
          telegramUsername: true,
          firstName: true,
          walletBalance: true,
          _count: { select: { referredUsers: true } },
          walletTransactions: {
            select: { amount: true, type: true }
          }
        },
        orderBy: {
          referredUsers: { _count: 'desc' }
        },
        skip,
        take: limit,
      }),
      prisma.user.count(baseQuery)
    ]);

    const mappedData = users.map(u => {
      const totalEarned = u.walletTransactions
        .filter(t => t.type === 'EARNED')
        .reduce((acc, tx) => acc + tx.amount, 0);
      const totalSpent = u.walletTransactions
        .filter(t => t.type === 'SPENT')
        .reduce((acc, tx) => acc + tx.amount, 0);
      
      // Calculate true balance in case DB column is out of sync
      const derivedBalance = totalEarned - totalSpent;

      return {
        id: u.id,
        telegramUsername: u.telegramUsername,
        firstName: u.firstName,
        totalInvites: u._count.referredUsers,
        walletBalance: derivedBalance > u.walletBalance ? derivedBalance : u.walletBalance,
        totalEarned
      };
    });

    res.json({
      success: true,
      data: mappedData,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) }
    });
  } catch (error) {
    console.error('[adminGetAffiliates]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// ─── Wallet & Affiliate destructive actions ──────────────────────────────────
export const adminAdjustWallet = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.params.id as string;
    const { amount, description } = req.body;

    const numAmount = Math.round(Number(amount) * 100) / 100;
    if (amount === undefined || amount === null || amount === '' || !Number.isFinite(numAmount) || numAmount === 0) {
      res.status(400).json({ success: false, message: 'Enter an amount other than 0' });
      return;
    }
    if (Math.abs(numAmount) > 1_000_000) {
      res.status(400).json({ success: false, message: 'Amount is too large' });
      return;
    }
    const note = typeof description === 'string' && description.trim() ? description.trim().slice(0, 200) : 'Admin manual adjustment';

    // The Super Badge never touches walletBalance (badge holders' wallet orders are
    // simply not charged), so the real balance is always walletBalance.
    const result = await prisma.$transaction(async (tx) => {
      const user = await tx.user.findUnique({ where: { id: userId }, select: { walletBalance: true } });
      if (!user) return { error: 404 as const };
      if (user.walletBalance + numAmount < 0) return { error: 'insufficient' as const, current: user.walletBalance };

      // Conditional update so a concurrent spend can't push the balance below 0
      const updated = await tx.user.updateMany({
        where: { id: userId, ...(numAmount < 0 && { walletBalance: { gte: -numAmount } }) },
        data: { walletBalance: { increment: numAmount } },
      });
      if (updated.count === 0) return { error: 'insufficient' as const, current: user.walletBalance };

      await tx.walletTransaction.create({
        data: { userId, amount: Math.abs(numAmount), type: numAmount > 0 ? 'EARNED' : 'SPENT', description: note },
      });
      return { newBalance: Math.round((user.walletBalance + numAmount) * 100) / 100 };
    });

    if ('error' in result) {
      if (result.error === 404) {
        res.status(404).json({ success: false, message: 'User not found' });
      } else {
        res.status(400).json({ success: false, message: `Can't remove more than the current balance (LKR ${(result.current ?? 0).toLocaleString()})` });
      }
      return;
    }

    const clientIp =
      (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim() ??
      req.socket?.remoteAddress ?? 'unknown';
    prisma.auditLog.create({
      data: {
        action: AuditAction.WALLET_ADJUST,
        adminId: req.user!.id,
        targetUserId: userId,
        ip: clientIp,
        metadata: JSON.stringify({ amount: numAmount, description: note, newBalance: result.newBalance }),
      },
    }).catch((e: unknown) => console.error('[adminAdjustWallet] Audit log write failed:', e));

    dispatchNotification(
      userId,
      'wallet_bonus',
      numAmount > 0 ? `LKR ${numAmount.toLocaleString()} added to your wallet` : `LKR ${Math.abs(numAmount).toLocaleString()} removed from your wallet`,
      note,
    ).catch(e => console.error(e));

    res.json({ success: true, message: 'Wallet adjusted successfully', data: { walletBalance: result.newBalance } });
  } catch (error) {
    console.error('[adminAdjustWallet]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const adminClearAffiliateData = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    // 1. Delete all wallet transactions
    // 2. Reset all user wallet balances, referredById, and referralCodes
    await prisma.$transaction([
      prisma.walletTransaction.deleteMany({}),
      prisma.user.updateMany({
        data: {
          walletBalance: 0,
          referredById: null,
          referralCode: null
        }
      })
    ]);

    res.json({ success: true, message: 'Affiliate database cleared successfully. Fresh start!' });
  } catch (error) {
    console.error('[adminClearAffiliateData]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};
// ─── Bank Accounts Management (Admin) ──────────────────────────────────────────

export const adminReorderBankAccounts = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { updates } = req.body as { updates: { id: string; order: number }[] };

    if (!Array.isArray(updates) || updates.length === 0) {
      res.status(400).json({ success: false, message: 'Updates array is required' });
      return;
    }

    await prisma.$transaction(
      updates.map((u) =>
        prisma.bankAccount.update({
          where: { id: u.id },
          data: { order: u.order },
        })
      )
    );

    res.json({ success: true, message: 'Bank accounts reordered successfully' });
  } catch (error) {
    console.error('[adminReorderBankAccounts]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const adminGetBankAccounts = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const accounts = await prisma.bankAccount.findMany({
      orderBy: { order: 'asc' },
    });
    res.json({ success: true, data: accounts });
  } catch (error) {
    console.error('[adminGetBankAccounts]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const adminCreateBankAccount = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { bankName, accountName, accountNumber, branch, isActive, order } = req.body;
    if (!bankName || !accountName || !accountNumber) {
      res.status(400).json({ success: false, message: 'Missing required fields' });
      return;
    }

    let logo = null;
    if (req.file) {
      const filename = `bank_${Date.now()}`;
      logo = await uploadBanner(req.file.buffer, filename);
    }

    const account = await prisma.bankAccount.create({
      data: {
        bankName,
        accountName,
        accountNumber,
        branch,
        logo,
        isActive: isActive !== undefined ? isActive === 'true' || isActive === true : true,
        order: order !== undefined && order !== '' ? parseInt(String(order)) : 0,
      },
    });

    res.json({ success: true, data: account });
  } catch (error) {
    console.error('[adminCreateBankAccount]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const adminUpdateBankAccount = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const { bankName, accountName, accountNumber, branch, isActive, order } = req.body;

    const dataToUpdate: any = {
      bankName,
      accountName,
      accountNumber,
      branch,
    };
    
    if (isActive !== undefined) {
      dataToUpdate.isActive = isActive === 'true' || isActive === true;
    }
    if (order !== undefined && order !== '') {
      dataToUpdate.order = parseInt(String(order));
    }
    
    if (req.file) {
      const filename = `bank_${id}_${Date.now()}`;
      dataToUpdate.logo = await uploadBanner(req.file.buffer, filename);
    }

    const account = await prisma.bankAccount.update({
      where: { id: id as string },
      data: dataToUpdate,
    });

    res.json({ success: true, data: account });
  } catch (error) {
    console.error('[adminUpdateBankAccount]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

export const adminDeleteBankAccount = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    await prisma.bankAccount.delete({ where: { id: id as string } });
    res.json({ success: true, message: 'Bank account deleted' });
  } catch (error) {
    console.error('[adminDeleteBankAccount]', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};
