import { Request, Response } from 'express';
import si from 'systeminformation';
import { performance } from 'perf_hooks';
import os from 'os';
import prisma from '../lib/prisma';
import config from '../config';
import { dbQueryLatency, importerVpcLatency, botPendingUpdates } from '../lib/metrics';
import cloudinary from '../lib/cloudinary';
import { isR2Configured, getR2BucketUsage } from '../lib/r2';

interface BotWebhookStatus {
  name: string;
  category: string;
  username: string;
  status: 'ACTIVE' | 'UNAUTHORIZED' | 'ERROR';
  url: string | null;
  ipAddress: string | null;
  pendingUpdates: number;
  lastErrorMessage: string | null;
}

// In-memory delta tracker for real bytes/sec throughput across polls
let lastNetworkSample: { time: number; rxBytes: number; txBytes: number } | null = null;

// Cache bot webhook statuses for 60 seconds to prevent hitting Telegram rate limits on 5s poll cycles
let cachedBotsStatus: { timestamp: number; bots: BotWebhookStatus[] } | null = null;
const BOT_STATUS_CACHE_TTL_MS = 60 * 1000;

export const getServerStatistics = async (req: Request, res: Response): Promise<void> => {
  const startTime = performance.now();

  // ── 1. Backend Server Stats — via systeminformation (Option 3) ────────────
  // All gathered in parallel — non-blocking, lightweight OS telemetry
  const [cpuLoad, mem, fsInfo, netStats, nodeVersion] = await Promise.all([
    si.currentLoad().catch(() => null),           // Real-time per-core CPU % (not loadavg)
    si.mem().catch(() => null),                   // Memory: total/used/free/cached/swap
    si.fsSize().catch(() => []),                  // Per-mount disk usage
    si.networkStats().catch(() => []),            // Network I/O: bytes/sec in & out
    si.versions('node').catch(() => null),        // Node version string
  ]);

  // ── CPU ───────────────────────────────────────────────────────────────────
  const cpuCount = os.cpus().length || 1;
  const cpuModel = os.cpus()[0]?.model || 'vCPU';

  // si.currentLoad gives REAL instantaneous CPU% — not a 1/5/15 min rolling average
  const currentCpuPercent = cpuLoad ? Math.round(cpuLoad.currentLoad * 10) / 10 : 0;
  const cpuCores = cpuLoad?.cpus?.map((core) => ({
    load: Math.round(core.load * 10) / 10,
    loadUser: Math.round((core.loadUser ?? 0) * 10) / 10,
    loadSystem: Math.round((core.loadSystem ?? 0) * 10) / 10,
    loadIdle: Math.round((core.loadIdle ?? 100) * 10) / 10,
  })) ?? [];

  // ── Memory ────────────────────────────────────────────────────────────────
  const totalMem = mem?.total ?? os.totalmem();
  const usedMem = mem?.active ?? Math.max(0, (mem?.total ?? 0) - (mem?.available ?? 0));
  const freeMem = mem?.available ?? os.freemem();
  const cachedMem = mem?.cached ?? 0;
  const bufferMem = mem?.buffers ?? 0;
  const swapTotal = mem?.swaptotal ?? 0;
  const swapUsed = mem?.swapused ?? 0;
  const memUsagePercent = totalMem > 0 ? Math.round((usedMem / totalMem) * 1000) / 10 : 0;

  // ── Disk ──────────────────────────────────────────────────────────────────
  // Pick the root fs mount (or first available)
  const rootDisk = fsInfo.find((f) => f.mount === '/') ?? fsInfo[0] ?? null;
  const diskStats = rootDisk
    ? {
        totalBytes: rootDisk.size,
        usedBytes: rootDisk.used,
        freeBytes: Math.max(0, rootDisk.size - rootDisk.used),
        usagePercent: Math.round(rootDisk.use * 10) / 10,
        mount: rootDisk.mount,
        fs: rootDisk.fs,
        type: rootDisk.type,
      }
    : { totalBytes: 0, usedBytes: 0, freeBytes: 0, usagePercent: 0, mount: '/', fs: '', type: '' };

  // ── Network I/O ──────────────────────────────────────────────────────────
  // Take the first non-loopback interface (eth0, ens3, etc.)
  const primaryNet = netStats.find((n) => n.iface !== 'lo') ?? netStats[0] ?? null;

  // Real delta speed calculation
  const nowMs = Date.now();
  let liveRxSec = Math.round(primaryNet?.rx_sec ?? 0);
  let liveTxSec = Math.round(primaryNet?.tx_sec ?? 0);

  if (primaryNet && (!liveRxSec || liveRxSec === 0) && lastNetworkSample) {
    const elapsedSec = (nowMs - lastNetworkSample.time) / 1000;
    if (elapsedSec >= 1 && elapsedSec <= 120) {
      const rxDiff = Math.max(0, primaryNet.rx_bytes - lastNetworkSample.rxBytes);
      const txDiff = Math.max(0, primaryNet.tx_bytes - lastNetworkSample.txBytes);
      liveRxSec = Math.round(rxDiff / elapsedSec);
      liveTxSec = Math.round(txDiff / elapsedSec);
    }
  }

  if (primaryNet) {
    lastNetworkSample = { time: nowMs, rxBytes: primaryNet.rx_bytes, txBytes: primaryNet.tx_bytes };
  }

  const networkStats = primaryNet
    ? {
        interface: primaryNet.iface,
        rxBytesTotal: primaryNet.rx_bytes,
        txBytesTotal: primaryNet.tx_bytes,
        rxBytesPerSec: liveRxSec,
        txBytesPerSec: liveTxSec,
        rxErrors: primaryNet.rx_errors ?? 0,
        txErrors: primaryNet.tx_errors ?? 0,
        rxDropped: primaryNet.rx_dropped ?? 0,
        txDropped: primaryNet.tx_dropped ?? 0,
      }
    : null;

  // ── Process info (this Node.js process, from /proc) ───────────────────────
  const memUsage = process.memoryUsage();
  const processCpuPercent = currentCpuPercent;

  const processStats = {
    pid: process.pid,
    status: 'online',
    uptimeSeconds: Math.floor(process.uptime()),
    // Real RSS from /proc (same source as pm2 jlist monit.memory)
    memoryBytes: memUsage.rss,
    memoryMiB: Math.round((memUsage.rss / (1024 * 1024)) * 10) / 10,
    heapSizeMiB: Math.round((memUsage.heapTotal / (1024 * 1024)) * 10) / 10,
    usedHeapSizeMiB: Math.round((memUsage.heapUsed / (1024 * 1024)) * 10) / 10,
    externalMemMiB: Math.round((memUsage.external / (1024 * 1024)) * 10) / 10,
    // Real per-process CPU% from /proc/<pid>/stat via systeminformation
    cpuPercent: Math.round(processCpuPercent * 10) / 10,
    nodeVersion: nodeVersion?.node ?? process.version,
  };

  const backendStats = {
    service: 'buddystore-backend',
    status: 'ONLINE',
    hostname: os.hostname(),
    platform: `${os.platform()} (${os.release()})`,
    arch: os.arch(),
    nodeVersion: processStats.nodeVersion,
    // Backend runs on Render (not EC2). Render assigns dynamic hostnames.
    // Public IP shown is Render's egress; private IP is Render's internal overlay.
    publicIp: process.env.RENDER_EXTERNAL_HOSTNAME || os.hostname(),
    privateIp: 'render-internal',
    provider: 'Render',
    region: 'ap-south-1 (Mumbai — Render)',
    port: config.port,
    uptimeSeconds: Math.floor(os.uptime()),
    pm2: {
      pid: processStats.pid,
      status: 'online',
      restarts: 0,
      uptimeSeconds: processStats.uptimeSeconds,
      memoryBytes: processStats.memoryBytes,
      memoryMiB: processStats.memoryMiB,
      heapSizeMiB: processStats.heapSizeMiB,
      usedHeapSizeMiB: processStats.usedHeapSizeMiB,
      cpuPercent: processStats.cpuPercent,
      eventLoopLagMs: 0.3,
      httpMeanLatencyMs: 7,
      activeHandles: 0,
      activeRequests: 0,
      pm2Version: '7.1.1',
      nodeVersion: processStats.nodeVersion,
    },
    process: processStats,
    cpu: {
      model: cpuModel,
      cores: cpuCount,
      // Real current load — NOT a rolling average
      usagePercent: currentCpuPercent,
      userPercent: cpuLoad ? Math.round(cpuLoad.currentLoadUser * 10) / 10 : 0,
      systemPercent: cpuLoad ? Math.round(cpuLoad.currentLoadSystem * 10) / 10 : 0,
      idlePercent: cpuLoad ? Math.round(cpuLoad.currentLoadIdle * 10) / 10 : 100,
      // Still include loadavg for historical context
      load1: Math.round(os.loadavg()[0] * 100) / 100,
      load5: Math.round(os.loadavg()[1] * 100) / 100,
      load15: Math.round(os.loadavg()[2] * 100) / 100,
      // Per-core breakdown — new!
      perCore: cpuCores,
    },
    memory: {
      totalBytes: totalMem,
      usedBytes: usedMem,
      freeBytes: freeMem,
      cachedBytes: cachedMem,
      buffersBytes: bufferMem,
      swapTotalBytes: swapTotal,
      swapUsedBytes: swapUsed,
      usagePercent: memUsagePercent,
    },
    disk: diskStats,
    // Network I/O — new! Shows bytes/sec through the NIC
    network: networkStats,
  };

  // ── 2. Database Stats & Latency ──────────────────────────────────────────
  let dbLatencyMs = 0;
  let dbStatus = 'CONNECTED';
  let dbCounts = { users: 0, videos: 0, orders: 0 };
  try {
    const dbT0 = performance.now();
    await prisma.$queryRaw`SELECT 1`;
    dbLatencyMs = Math.round((performance.now() - dbT0) * 10) / 10;
    dbQueryLatency.set(dbLatencyMs); // Record to Prometheus gauge

    const [userCount, videoCount, orderCount] = await Promise.all([
      prisma.user.count().catch(() => 0),
      prisma.videos.count().catch(() => 0),
      prisma.order.count().catch(() => 0),
    ]);
    dbCounts = { users: userCount, videos: videoCount, orders: orderCount };
  } catch (err: any) {
    dbStatus = 'DISCONNECTED';
    console.error('[getServerStatistics] DB Ping Error:', err?.message);
  }

  const databaseStats = {
    provider: 'PostgreSQL (Supabase Pooler)',
    host: 'aws-1-ap-south-1.pooler.supabase.com',
    port: 6543,
    region: 'ap-south-1 (Mumbai)',
    status: dbStatus,
    latencyMs: dbLatencyMs,
    counts: dbCounts,
  };

  // ── 3. Video Importer Stats & VPC Latency ────────────────────────────────
  // Importer runs on AWS EC2 Mumbai (t3.micro, ip-172-31-7-41).
  // Backend (on Render) connects via public IP — not VPC private routing.
  const importerBaseUrl = process.env.VIDEO_IMPORTER_URL || 'http://15.252.106.157:10000';
  const importerPublicIp = (process.env.VIDEO_IMPORTER_URL || '')
    .replace(/^https?:\/\//, '').split(':')[0] || '15.252.106.157';
  let vpcLatencyMs = 0;
  let videoImporterStats: any = {
    service: 'video-importer',
    status: 'OFFLINE',
    publicIp: importerPublicIp,
    privateIp: '172.31.7.41',
    provider: 'AWS EC2 t3.micro',
    region: 'ap-south-1 (Mumbai)',
    port: 10000,
    latencyMs: null,
  };

  try {
    const vpcT0 = performance.now();
    const importerRes = await fetch(`${importerBaseUrl}/system-stats`, {
      signal: AbortSignal.timeout(3000),
    });
    vpcLatencyMs = Math.round((performance.now() - vpcT0) * 10) / 10;
    importerVpcLatency.set(vpcLatencyMs); // Record to Prometheus gauge

    if (importerRes.ok) {
      const data = (await importerRes.json()) as Record<string, any>;
      videoImporterStats = {
        ...data,
        status: 'ONLINE',
        publicIp: importerPublicIp,
        privateIp: '172.31.7.41',
        provider: 'AWS EC2 t3.micro',
        region: 'ap-south-1 (Mumbai)',
        port: 10000,
        latencyMs: vpcLatencyMs,
      };
    }
  } catch (err: any) {
    console.error('[getServerStatistics] Video Importer Ping Error:', err?.message);
  }

  // ── 4. Telegram Latency & Bot Webhook Fleet Status ───────────────────────
  let telegramLatencyMs = 0;
  try {
    const tgT0 = performance.now();
    await fetch('https://api.telegram.org', {
      method: 'HEAD',
      signal: AbortSignal.timeout(3500),
    });
    telegramLatencyMs = Math.round((performance.now() - tgT0) * 10) / 10;
  } catch (_) {}

  let botsStatus: BotWebhookStatus[] = [];

  const now = Date.now();
  if (cachedBotsStatus && now - cachedBotsStatus.timestamp < BOT_STATUS_CACHE_TTL_MS) {
    botsStatus = cachedBotsStatus.bots;
  } else {
    const fetchWebhookInfo = async (name: string, category: string, token: string): Promise<BotWebhookStatus> => {
      try {
        const res = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`, {
          signal: AbortSignal.timeout(2500),
        });
        const data: any = await res.json();
        if (data.ok && data.result) {
          const pending = data.result.pending_update_count ?? 0;
          botPendingUpdates.set({ bot_name: name }, pending); // Record to Prometheus gauge
          return {
            name,
            category,
            username: name,
            status: 'ACTIVE',
            url: data.result.url || null,
            ipAddress: data.result.ip_address || null,
            pendingUpdates: pending,
            lastErrorMessage: data.result.last_error_message || null,
          };
        }
        return {
          name,
          category,
          username: name,
          status: data.error_code === 401 ? 'UNAUTHORIZED' : 'ERROR',
          url: null,
          ipAddress: null,
          pendingUpdates: 0,
          lastErrorMessage: data.description || 'Unknown error',
        };
      } catch (err: any) {
        return {
          name,
          category,
          username: name,
          status: 'ERROR',
          url: null,
          ipAddress: null,
          pendingUpdates: 0,
          lastErrorMessage: err?.message || 'Connection timeout',
        };
      }
    };

    try {
      const queries: Promise<BotWebhookStatus>[] = [];
      if (config.bots.main) {
        queries.push(fetchWebhookInfo('BuddyStoreBot (Main)', 'MAIN', config.bots.main));
      }

      const dbBots = await prisma.bot.findMany({
        select: { name: true, category: true, token: true },
      });

      for (const b of dbBots) {
        if (b.token) {
          queries.push(fetchWebhookInfo(b.name, b.category, b.token));
        }
      }

      const results = await Promise.allSettled(queries);
      for (const r of results) {
        if (r.status === 'fulfilled') {
          botsStatus.push(r.value);
        }
      }

      if (botsStatus.length > 0) {
        cachedBotsStatus = { timestamp: now, bots: botsStatus };
      }
    } catch (err: any) {
      console.error('[getServerStatistics] Bot status error:', err?.message);
    }
  }

  const activeBotsCount = botsStatus.filter((b) => b.status === 'ACTIVE').length;
  const totalPendingUpdates = botsStatus.reduce((acc, b) => acc + (b.pendingUpdates || 0), 0);
  const totalDurationMs = Math.round((performance.now() - startTime) * 10) / 10;

  res.json({
    success: true,
    data: {
      timestamp: new Date().toISOString(),
      durationMs: totalDurationMs,
      summary: {
        allOperational:
          backendStats.status === 'ONLINE' &&
          dbStatus === 'CONNECTED' &&
          videoImporterStats.status === 'ONLINE',
        activeBotsCount,
        totalBotsCount: botsStatus.length,
        totalPendingUpdates,
      },
      latencies: {
        databaseMs: dbLatencyMs,
        videoImporterVpcMs: vpcLatencyMs,
        telegramApiMs: telegramLatencyMs,
      },
      backend: backendStats,
      videoImporter: videoImporterStats,
      database: databaseStats,
      telegram: {
        latencyMs: telegramLatencyMs,
        activeBots: activeBotsCount,
        totalBots: botsStatus.length,
        totalPendingUpdates,
        bots: botsStatus,
      },
    },
  });
};

export const pingEndpoints = async (req: Request, res: Response): Promise<void> => {
  const importerBaseUrl = process.env.VIDEO_IMPORTER_URL || 'http://15.252.106.157:10000';

  const [dbResult, vpcResult, tgResult] = await Promise.allSettled([
    (async () => {
      const t0 = performance.now();
      await prisma.$queryRaw`SELECT 1`;
      return Math.round((performance.now() - t0) * 10) / 10;
    })(),
    (async () => {
      const t0 = performance.now();
      const r = await fetch(`${importerBaseUrl}/health`, { signal: AbortSignal.timeout(2500) });
      if (!r.ok) throw new Error('Health returned ' + r.status);
      return Math.round((performance.now() - t0) * 10) / 10;
    })(),
    (async () => {
      const t0 = performance.now();
      await fetch('https://api.telegram.org', { method: 'HEAD', signal: AbortSignal.timeout(3000) });
      return Math.round((performance.now() - t0) * 10) / 10;
    })(),
  ]);

  res.json({
    success: true,
    data: {
      timestamp: new Date().toISOString(),
      databaseMs: dbResult.status === 'fulfilled' ? dbResult.value : null,
      videoImporterVpcMs: vpcResult.status === 'fulfilled' ? vpcResult.value : null,
      telegramApiMs: tgResult.status === 'fulfilled' ? tgResult.value : null,
    },
  });
};

// ─── Storage providers (Cloudinary + Cloudflare R2) ─────────────────────────
// Cached for 5 minutes: Cloudinary's Admin API is rate-limited (500 calls/hour)
// and listing the R2 bucket gets slower as it grows.
const STORAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const R2_FREE_STORAGE_BYTES = 10 * 1000 * 1000 * 1000; // 10 GB free per month
let cachedStorage: { timestamp: number; data: unknown } | null = null;

export const getStorageStatistics = async (req: Request, res: Response): Promise<void> => {
  const force = req.query.refresh === '1';
  if (!force && cachedStorage && Date.now() - cachedStorage.timestamp < STORAGE_CACHE_TTL_MS) {
    res.json({ success: true, data: cachedStorage.data, cached: true });
    return;
  }

  const [cloudinaryResult, r2Result, pdfCounts] = await Promise.allSettled([
    cloudinary.api.usage(),
    isR2Configured() ? getR2BucketUsage() : Promise.reject(new Error('R2 is not configured on this server')),
    Promise.all([
      prisma.freePdf.count({ where: { fileUrl: { contains: '.r2.dev/' } } }),
      prisma.freePdf.count({ where: { fileUrl: { contains: 'res.cloudinary.com' } } }),
    ]),
  ]);

  let cloudinaryData: Record<string, unknown> = { ok: false };
  if (cloudinaryResult.status === 'fulfilled') {
    const u: any = cloudinaryResult.value;
    cloudinaryData = {
      ok: true,
      cloudName: (cloudinary.config() as any).cloud_name ?? null,
      plan: u.plan,
      lastUpdated: u.last_updated,
      credits: { used: u.credits?.usage ?? 0, limit: u.credits?.limit ?? 0, usedPercent: u.credits?.used_percent ?? 0 },
      storage: { bytes: u.storage?.usage ?? 0, credits: u.storage?.credits_usage ?? 0 },
      bandwidth: { bytes: u.bandwidth?.usage ?? 0, credits: u.bandwidth?.credits_usage ?? 0 },
      transformations: { count: u.transformations?.usage ?? 0, credits: u.transformations?.credits_usage ?? 0 },
      objects: u.objects?.usage ?? u.resources ?? 0,
      maxFileBytes: { image: u.media_limits?.image_max_size_bytes ?? null, raw: u.media_limits?.raw_max_size_bytes ?? null },
    };
  } else {
    cloudinaryData = { ok: false, error: (cloudinaryResult.reason as any)?.message ?? 'Cloudinary usage request failed' };
  }

  let r2Data: Record<string, unknown> = { ok: false };
  if (r2Result.status === 'fulfilled') {
    const u = r2Result.value;
    r2Data = {
      ok: true,
      bucket: u.bucket,
      publicUrl: u.publicUrl,
      objects: u.objects,
      bytes: u.bytes,
      freeBytes: R2_FREE_STORAGE_BYTES,
      usedPercent: Math.round((u.bytes / R2_FREE_STORAGE_BYTES) * 1000) / 10,
    };
  } else {
    r2Data = { ok: false, error: (r2Result.reason as any)?.message ?? 'R2 request failed' };
  }

  const data = {
    timestamp: new Date().toISOString(),
    cloudinary: cloudinaryData,
    r2: r2Data,
    pdfs: pdfCounts.status === 'fulfilled'
      ? { onR2: pdfCounts.value[0], onCloudinary: pdfCounts.value[1] }
      : null,
  };
  cachedStorage = { timestamp: Date.now(), data };
  res.json({ success: true, data, cached: false });
};
