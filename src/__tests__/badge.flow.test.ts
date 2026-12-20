/**
 * Super Badge end-to-end flows against the mocked database:
 * buy (wallet / receipt), admin confirm & reject, renew, perks ("apply"), expiry.
 */
import request from 'supertest';
import cron from 'node-cron';
import app from '../app';
import prisma from '../lib/prisma';
import { MockPrisma } from './__mocks__/prisma';
import { uploadReceipt } from './__mocks__/cloudinary';
import { fakeUser, fakeAdmin, userToken, adminToken, USER_ID, ADMIN_ID } from './helpers/auth.helper';
import { hasActiveBadge, invalidateBadgeCache } from '../controllers/badge.controller';

jest.mock('../jobs/video.queue', () => ({ videoDeliveryQueue: { add: jest.fn() } }));
jest.mock('../services/crypto.service', () => ({ CryptoService: {} }));
jest.mock('../controllers/notification.controller', () => ({
  ...jest.requireActual('../controllers/notification.controller'),
  dispatchNotification: jest.fn().mockResolvedValue(undefined),
}));
import { dispatchNotification } from '../controllers/notification.controller';

const db = prisma as unknown as MockPrisma;
const DAY = 86_400_000;
const PLAN = { id: 'plan-30', name: '1 Month', durationDays: 30, price: 1500, isActive: true };

/** Days between two dates, rounded (absorbs DST and ms jitter). */
const daysBetween = (a: Date, b: Date) => Math.round((b.getTime() - a.getTime()) / DAY);

function signedInAs(walletBalance = 0) {
  db.user.findUnique.mockImplementation(((args: { where: { id?: string } }) =>
    Promise.resolve(args.where.id === ADMIN_ID ? fakeAdmin : { ...fakeUser, walletBalance })) as never);
}

/** Run interactive transactions against the same mock client. */
function passThroughTransactions() {
  db.$transaction.mockImplementation(((fn: unknown) =>
    typeof fn === 'function' ? (fn as (tx: unknown) => unknown)(db) : Promise.all(fn as unknown[])) as never);
}

beforeEach(() => {
  jest.clearAllMocks();
  invalidateBadgeCache(USER_ID);
  passThroughTransactions();
  db.superBadgePlan.findUnique.mockResolvedValue(PLAN as never);
  db.setting.findUnique.mockResolvedValue(null); // payment methods: defaults (all on)
  db.auditLog.create.mockResolvedValue({} as never);
});

const buy = (fields: Record<string, string>, receipt = false) => {
  let r = request(app).post('/api/v1/badge/purchase').set('Authorization', `Bearer ${userToken()}`);
  for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
  if (receipt) r = r.attach('receipt', Buffer.from('fake-image'), 'receipt.jpg');
  return r;
};

// ───────────────────────────────────────────────────────────────────────────────
describe('Buy with wallet', () => {
  it('activates a new badge for 30 days and charges the wallet once', async () => {
    signedInAs(5000);
    db.user.updateMany.mockResolvedValue({ count: 1 });
    db.superBadge.findUnique.mockResolvedValue(null);

    const before = new Date();
    const res = await buy({ planId: PLAN.id, paymentMethod: 'WALLET' });

    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Super Badge activated!');
    expect(db.user.updateMany).toHaveBeenCalledWith({
      where: { id: USER_ID, walletBalance: { gte: 1500 } },
      data: { walletBalance: { decrement: 1500 } },
    });
    const upsert = db.superBadge.upsert.mock.calls[0][0];
    expect(upsert.create).toMatchObject({ status: 'ACTIVE', paymentMethod: 'WALLET', planId: PLAN.id });
    expect(daysBetween(before, upsert.create.expiresAt as Date)).toBe(30);
    expect(db.walletTransaction.create).toHaveBeenCalledTimes(1);
  });

  it('refuses when the wallet is short, without creating a badge', async () => {
    signedInAs(100);
    db.user.updateMany.mockResolvedValue({ count: 0 }); // conditional decrement matched nothing

    const res = await buy({ planId: PLAN.id, paymentMethod: 'WALLET' });

    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Insufficient wallet balance/);
    expect(db.superBadge.upsert).not.toHaveBeenCalled();
    expect(db.walletTransaction.create).not.toHaveBeenCalled();
  });

  it('rejects an inactive plan', async () => {
    signedInAs(5000);
    db.superBadgePlan.findUnique.mockResolvedValue({ ...PLAN, isActive: false } as never);
    const res = await buy({ planId: PLAN.id, paymentMethod: 'WALLET' });
    expect(res.status).toBe(404);
  });
});

// ───────────────────────────────────────────────────────────────────────────────
describe('Renew (bank, Binance or crypto — not wallet)', () => {
  const live = () => ({ status: 'ACTIVE', expiresAt: new Date(Date.now() + 10 * DAY) });

  it('bank renewal keeps the current expiry and perks while it waits for review', async () => {
    signedInAs();
    const current = live();
    db.superBadge.findUnique.mockResolvedValue(current as never);

    const res = await buy({ planId: PLAN.id, paymentMethod: 'BANK' }, true);

    expect(res.status).toBe(200);
    expect(res.body.message).toMatch(/stays active/);
    const call = db.superBadge.update.mock.calls[0][0];
    expect(call.data).toMatchObject({ status: 'PENDING_PAYMENT', paymentMethod: 'BANK', planId: PLAN.id });
    expect(call.data).not.toHaveProperty('expiresAt');
    expect(uploadReceipt).toHaveBeenCalledTimes(1);
  });

  it('Binance and crypto renewals work the same way as bank', async () => {
    signedInAs();
    db.superBadge.findUnique.mockResolvedValue(live() as never);

    expect((await buy({ planId: PLAN.id, paymentMethod: 'BINANCE' }, true)).status).toBe(200);
    expect((await buy({ planId: PLAN.id, paymentMethod: 'CRYPTO', txHash: '0xabc' })).status).toBe(200);

    const [binance, crypto] = db.superBadge.update.mock.calls.map((c) => c[0].data);
    expect(binance).toMatchObject({ status: 'PENDING_PAYMENT', paymentMethod: 'BINANCE' });
    expect(crypto).toMatchObject({ status: 'PENDING_PAYMENT', paymentMethod: 'CRYPTO', receiptUrl: 'CRYPTO_TXID:0xabc' });
    expect(binance).not.toHaveProperty('expiresAt');
    expect(db.superBadge.upsert).not.toHaveBeenCalled();
  });

  it('wallet renewal is refused before anything is charged', async () => {
    signedInAs(5000);
    db.superBadge.findUnique.mockResolvedValue(live() as never);
    const res = await buy({ planId: PLAN.id, paymentMethod: 'WALLET' });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/wallet/);
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(db.superBadge.upsert).not.toHaveBeenCalled();
  });

  it('perks stay on while a renewal is under review', async () => {
    invalidateBadgeCache(USER_ID);
    db.superBadge.findUnique.mockResolvedValue({ status: 'PENDING_PAYMENT', expiresAt: new Date(Date.now() + DAY) } as never);
    expect(await hasActiveBadge(USER_ID)).toBe(true);
  });

  it('status endpoint reports a renewal under review as active + renewalPending', async () => {
    signedInAs();
    db.superBadge.findUnique.mockResolvedValue({
      id: 'b1', status: 'PENDING_PAYMENT', expiresAt: new Date(Date.now() + DAY), plan: PLAN, createdAt: new Date(),
    } as never);
    const res = await request(app).get('/api/v1/badge/status').set('Authorization', `Bearer ${userToken()}`);
    expect(res.body.data).toMatchObject({ status: 'ACTIVE', isActive: true, renewalPending: true });
  });

  it('confirming a renewal adds the plan on top of the remaining time', async () => {
    signedInAs();
    const currentExpiry = new Date(Date.now() + 10 * DAY);
    db.superBadge.findUnique.mockResolvedValue({
      id: 'b1', userId: USER_ID, status: 'PENDING_PAYMENT', expiresAt: currentExpiry, plan: { name: '1 Month', durationDays: 30 },
    } as never);
    db.superBadge.updateMany.mockResolvedValue({ count: 1 });

    const res = await request(app).post('/api/v1/badge/admin/confirm/b1').set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    expect(res.body.message).toBe('Renewal confirmed');
    const data = db.superBadge.updateMany.mock.calls[0][0].data;
    expect(data.status).toBe('ACTIVE');
    expect(daysBetween(currentExpiry, data.expiresAt as Date)).toBe(30);
  });

  it('rejecting a renewal keeps the current badge instead of deleting it', async () => {
    signedInAs();
    db.superBadge.findUnique.mockResolvedValue({
      status: 'PENDING_PAYMENT', userId: USER_ID, expiresAt: new Date(Date.now() + 10 * DAY),
    } as never);
    db.superBadge.updateMany.mockResolvedValue({ count: 1 });

    const res = await request(app).post('/api/v1/badge/admin/reject/b1').set('Authorization', `Bearer ${adminToken()}`);

    expect(res.status).toBe(200);
    expect(db.superBadge.delete).not.toHaveBeenCalled();
    expect(db.superBadge.updateMany.mock.calls[0][0].data).toEqual({ status: 'ACTIVE' });
    expect(dispatchNotification).toHaveBeenCalledWith(USER_ID, 'badge_rejected', expect.stringMatching(/Renewal/), expect.any(String));
  });

  it('a renewal that ran out while waiting is confirmed from today', async () => {
    signedInAs();
    db.superBadge.findUnique.mockResolvedValue({
      id: 'b1', userId: USER_ID, status: 'PENDING_PAYMENT', expiresAt: new Date(Date.now() - DAY), plan: { name: '1 Month', durationDays: 30 },
    } as never);
    db.superBadge.updateMany.mockResolvedValue({ count: 1 });
    const before = new Date();
    await request(app).post('/api/v1/badge/admin/confirm/b1').set('Authorization', `Bearer ${adminToken()}`);
    expect(daysBetween(before, db.superBadge.updateMany.mock.calls[0][0].data.expiresAt as Date)).toBe(30);
  });

  it('after the badge expires, buying again by bank is a normal new request', async () => {
    signedInAs();
    db.superBadge.findUnique.mockResolvedValue({ status: 'ACTIVE', expiresAt: new Date(Date.now() - DAY) } as never);
    const res = await buy({ planId: PLAN.id, paymentMethod: 'BANK' }, true);
    expect(res.status).toBe(200);
    expect(db.superBadge.upsert.mock.calls[0][0].update).toMatchObject({ status: 'PENDING_PAYMENT', expiresAt: new Date(0) });
  });

  it('a row left as EXPIRED no longer swallows the purchase silently', async () => {
    signedInAs();
    db.superBadge.findUnique.mockResolvedValue({ status: 'EXPIRED', expiresAt: new Date(Date.now() - DAY) } as never);
    const res = await buy({ planId: PLAN.id, paymentMethod: 'BINANCE' }, true);
    expect(res.status).toBe(200);
    expect(db.superBadge.upsert).toHaveBeenCalledTimes(1);
  });
});

// ───────────────────────────────────────────────────────────────────────────────
describe('Buy with receipt (bank / Binance / crypto)', () => {
  it('bank needs a receipt', async () => {
    signedInAs();
    db.superBadge.findUnique.mockResolvedValue(null);
    const res = await buy({ planId: PLAN.id, paymentMethod: 'BANK' });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Receipt is required');
  });

  it('bank with receipt creates a pending request and notifies admins', async () => {
    (dispatchNotification as jest.Mock).mockClear();
    signedInAs();
    db.superBadge.findUnique.mockResolvedValue(null);

    const res = await buy({ planId: PLAN.id, paymentMethod: 'BANK' }, true);

    expect(res.status).toBe(200);
    expect(uploadReceipt).toHaveBeenCalledTimes(1);
    expect(db.superBadge.upsert.mock.calls[0][0].create).toMatchObject({
      userId: USER_ID, planId: PLAN.id, status: 'PENDING_PAYMENT', paymentMethod: 'BANK',
    });
    expect(dispatchNotification).toHaveBeenCalledWith(null, 'system', expect.any(String), expect.stringContaining('BANK'));
  });

  it('a second receipt replaces the pending one', async () => {
    signedInAs();
    db.superBadge.findUnique.mockResolvedValue({ status: 'PENDING_PAYMENT', expiresAt: new Date(0) } as never);
    const res = await buy({ planId: PLAN.id, paymentMethod: 'BANK' }, true);
    expect(res.status).toBe(200);
    expect(db.superBadge.upsert.mock.calls[0][0].update.status).toBe('PENDING_PAYMENT');
  });

  it('crypto needs a TX hash, and stores it trimmed', async () => {
    signedInAs();
    db.superBadge.findUnique.mockResolvedValue(null);

    expect((await buy({ planId: PLAN.id, paymentMethod: 'CRYPTO', txHash: '   ' })).status).toBe(400);

    const res = await buy({ planId: PLAN.id, paymentMethod: 'CRYPTO', txHash: '  0xabc  ' });
    expect(res.status).toBe(200);
    expect(db.superBadge.upsert.mock.calls[0][0].create.receiptUrl).toBe('CRYPTO_TXID:0xabc');
    expect(uploadReceipt).not.toHaveBeenCalled();
  });

  it('a payment method switched off by the admin is refused', async () => {
    signedInAs();
    db.setting.findUnique.mockResolvedValue({ key: 'PAYMENT_METHODS', value: JSON.stringify({ bank: { enabled: false } }) } as never);
    const res = await buy({ planId: PLAN.id, paymentMethod: 'BANK' }, true);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/not available/);
  });

  it('unknown payment methods are refused', async () => {
    signedInAs();
    const res = await buy({ planId: PLAN.id, paymentMethod: 'STARS' });
    expect(res.status).toBe(400);
  });
});

// ───────────────────────────────────────────────────────────────────────────────
describe('Admin confirm / reject', () => {
  const confirm = (id: string) =>
    request(app).post(`/api/v1/badge/admin/confirm/${id}`).set('Authorization', `Bearer ${adminToken()}`);
  const reject = (id: string) =>
    request(app).post(`/api/v1/badge/admin/reject/${id}`).set('Authorization', `Bearer ${adminToken()}`);

  it('confirm activates for the plan length, counted from now', async () => {
    signedInAs();
    db.superBadge.findUnique.mockResolvedValue({
      id: 'b1', userId: USER_ID, status: 'PENDING_PAYMENT', expiresAt: new Date(0), plan: { name: '3 Months', durationDays: 90 },
    } as never);
    db.superBadge.updateMany.mockResolvedValue({ count: 1 });

    const before = new Date();
    const res = await confirm('b1');

    expect(res.status).toBe(200);
    const call = db.superBadge.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'b1', status: 'PENDING_PAYMENT' });
    expect(call.data.status).toBe('ACTIVE');
    expect(daysBetween(before, call.data.expiresAt as Date)).toBe(90);
  });

  it('a double-click confirm does not activate twice', async () => {
    signedInAs();
    db.superBadge.findUnique.mockResolvedValue({
      id: 'b1', userId: USER_ID, status: 'PENDING_PAYMENT', expiresAt: new Date(0), plan: { name: '1 Month', durationDays: 30 },
    } as never);
    db.superBadge.updateMany.mockResolvedValue({ count: 0 }); // the other click already flipped it
    const res = await confirm('b1');
    expect(res.status).toBe(400);
  });

  it('cannot confirm an already active badge', async () => {
    signedInAs();
    db.superBadge.findUnique.mockResolvedValue({ id: 'b1', userId: USER_ID, status: 'ACTIVE', plan: PLAN } as never);
    expect((await confirm('b1')).status).toBe(400);
    expect(db.superBadge.updateMany).not.toHaveBeenCalled();
  });

  it('reject deletes a pending request; an active badge cannot be rejected', async () => {
    signedInAs();
    db.superBadge.findUnique.mockResolvedValueOnce({ status: 'PENDING_PAYMENT', userId: USER_ID, expiresAt: new Date(0) } as never);
    expect((await reject('b1')).status).toBe(200);
    expect(db.superBadge.delete).toHaveBeenCalledWith({ where: { id: 'b1' } });

    db.superBadge.findUnique.mockResolvedValueOnce({ status: 'ACTIVE', userId: USER_ID } as never);
    expect((await reject('b2')).status).toBe(400);
  });

  it('regular users cannot confirm', async () => {
    signedInAs();
    const res = await request(app).post('/api/v1/badge/admin/confirm/b1').set('Authorization', `Bearer ${userToken()}`);
    expect(res.status).toBe(403);
  });
});

// ───────────────────────────────────────────────────────────────────────────────
describe('Perks apply only while the badge is live', () => {
  const cases: [string, object | null, boolean][] = [
    ['active, not expired', { status: 'ACTIVE', expiresAt: new Date(Date.now() + DAY) }, true],
    ['active but past expiry', { status: 'ACTIVE', expiresAt: new Date(Date.now() - 1000) }, false],
    ['first-time request waiting for review', { status: 'PENDING_PAYMENT', expiresAt: new Date(0) }, false],
    ['no badge', null, false],
  ];
  it.each(cases)('%s', async (_name, badge, expected) => {
    invalidateBadgeCache(USER_ID);
    db.superBadge.findUnique.mockResolvedValue(badge as never);
    expect(await hasActiveBadge(USER_ID)).toBe(expected);
  });

  it('badge holders get unlimited previews', async () => {
    signedInAs();
    db.superBadge.findUnique.mockResolvedValue({ status: 'ACTIVE', expiresAt: new Date(Date.now() + DAY) } as never);
    const res = await request(app).get('/api/v1/public/video-gallery/preview-quota').set('Authorization', `Bearer ${userToken()}`);
    expect(res.status).toBe(200);
    expect(res.body.isBadgeHolder).toBe(true);
  });

  it('status endpoint reports an expired badge as not active', async () => {
    signedInAs();
    db.superBadge.findUnique.mockResolvedValue({
      id: 'b1', status: 'ACTIVE', expiresAt: new Date(Date.now() - 1000), plan: PLAN, createdAt: new Date(),
    } as never);
    const res = await request(app).get('/api/v1/badge/status').set('Authorization', `Bearer ${userToken()}`);
    expect(res.body.data.isActive).toBe(false);
  });
});

// ───────────────────────────────────────────────────────────────────────────────
describe('Nightly expiry job', () => {
  let runExpiry: () => Promise<void>;
  beforeAll(async () => {
    const { initCronJobs } = await import('../jobs/cron');
    initCronJobs();
    const call = (cron.schedule as jest.Mock).mock.calls.find((c) => c[0] === '0 1 * * *');
    runExpiry = call![1];
  });

  it('removes expired badges, clears the perk cache and notifies the user', async () => {
    db.superBadge.findMany.mockResolvedValue([{ id: 'b1', userId: USER_ID }] as never);
    db.superBadge.deleteMany.mockResolvedValue({ count: 1 });

    // Warm the cache with "active" so we can see the job clears it
    db.superBadge.findUnique.mockResolvedValue({ status: 'ACTIVE', expiresAt: new Date(Date.now() + DAY) } as never);
    expect(await hasActiveBadge(USER_ID)).toBe(true);

    await runExpiry();

    const del = db.superBadge.deleteMany.mock.calls[0][0]!;
    expect(del.where).toMatchObject({ id: 'b1', status: 'ACTIVE' });
    expect(dispatchNotification).toHaveBeenCalledWith(USER_ID, 'badge_expired', expect.any(String), expect.any(String));

    db.superBadge.findUnique.mockResolvedValue(null);
    expect(await hasActiveBadge(USER_ID)).toBe(false);
  });

  it('keeps a badge the user renewed while the job was running', async () => {
    db.superBadge.findMany.mockResolvedValue([{ id: 'b1', userId: USER_ID }] as never);
    db.superBadge.deleteMany.mockResolvedValue({ count: 0 }); // expiry is now in the future
    await runExpiry();
    expect(dispatchNotification).not.toHaveBeenCalled();
  });
});

// ───────────────────────────────────────────────────────────────────────────────
describe('Admin wallet adjust for a badge holder', () => {
  it('changes the real wallet balance', async () => {
    signedInAs(200);
    db.user.updateMany.mockResolvedValue({ count: 1 });
    const res = await request(app)
      .post(`/api/v1/admin/users/${USER_ID}/wallet-adjust`)
      .set('Authorization', `Bearer ${adminToken()}`)
      .send({ amount: 300, description: 'test' });
    expect(res.status).toBe(200);
    expect(res.body.data.walletBalance).toBe(500);
    expect(db.user.updateMany.mock.calls[0][0].data).toEqual({ walletBalance: { increment: 300 } });
    expect(db.superBadge.update).not.toHaveBeenCalled();
  });
});
