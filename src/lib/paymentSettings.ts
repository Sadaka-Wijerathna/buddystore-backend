import prisma from './prisma';

/**
 * Checkout payment-method details (everything except bank accounts, which have their own table).
 * Stored as one JSON value in the `settings` table under PAYMENT_SETTINGS_KEY.
 * Defaults match the values that used to be hard-coded in the checkout page.
 */
export const PAYMENT_SETTINGS_KEY = 'PAYMENT_METHODS';

export interface CryptoNetwork {
  id: string;       // e.g. TRC20, BEP20
  name: string;     // shown to the buyer
  address: string;
  enabled: boolean;
}

export interface PaymentSettings {
  bank: { enabled: boolean };
  binance: {
    enabled: boolean;
    payId: string;
    payName: string;
    qrLink: string;     // encoded into the QR code
    currency: string;   // e.g. USDT
    lkrRate: number;    // LKR per 1 unit of `currency`
  };
  crypto: {
    enabled: boolean;
    ton: { enabled: boolean; address: string; lkrRate: number };
    usdt: { enabled: boolean; lkrRate: number; networks: CryptoNetwork[] };
  };
  stars: { enabled: boolean };
}

export const DEFAULT_PAYMENT_SETTINGS: PaymentSettings = {
  bank: { enabled: true },
  binance: {
    enabled: true,
    payId: '570856395',
    payName: 'BuddySeller',
    qrLink: 'https://app.binance.com/uni-qr/QYEecwTj',
    currency: 'USDT',
    lkrRate: 305,
  },
  crypto: {
    enabled: true,
    ton: { enabled: true, address: 'UQA9DPVbEZJ0q5mbz8jSuX0jhcASkUILxW7uQqoX-uNHH2Q2', lkrRate: 1590 },
    usdt: {
      enabled: true,
      lkrRate: 305,
      networks: [
        { id: 'TRC20', name: 'Tron (TRC-20)', address: 'TCAoaEMAPE1aGico5jQ64FEn9eR2cNafNf', enabled: true },
        { id: 'BEP20', name: 'BSC Smart Chain (BEP-20)', address: '0x9038252f1ae98f577903ace1f45bf6d729d0fad8', enabled: true },
        { id: 'POLYGON', name: 'Polygon POS', address: '0x9038252f1ae98f577903ace1f45bf6d729d0fad8', enabled: true },
        { id: 'SOL', name: 'Solana', address: 'GK8sYeqphgMmvekafXL2ihnjJP5b7X6eGsRTj3z5LgMg', enabled: true },
        { id: 'APT', name: 'Aptos', address: '0x374b7a4efb614f5bba55409f55ec4be3a7da41913ed4fdd664d7a5233b240d19', enabled: true },
        { id: 'ERC20', name: 'Ethereum (ERC-20)', address: '0x9038252f1ae98f577903ace1f45bf6d729d0fad8', enabled: true },
        { id: 'TON', name: 'TON Network', address: 'UQA9DPVbEZJ0q5mbz8jSuX0jhcASkUILxW7uQqoX-uNHH2Q2', enabled: true },
      ],
    },
  },
  stars: { enabled: true },
};

// ─── Sanitizing ───────────────────────────────────────────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, fallback: string, max = 300) => (typeof v === 'string' ? v.trim().slice(0, max) : fallback);
const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);
const rate = (v: unknown, fallback: number) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? parseFloat(v) : NaN;
  return Number.isFinite(n) && n > 0 && n < 10_000_000 ? n : fallback;
};

/** Merge any (possibly partial / old / malformed) value onto the defaults. Never throws. */
export function normalizePaymentSettings(input: unknown): PaymentSettings {
  const d = DEFAULT_PAYMENT_SETTINGS;
  const i = isObj(input) ? input : {};
  const bank = isObj(i.bank) ? i.bank : {};
  const bin = isObj(i.binance) ? i.binance : {};
  const cr = isObj(i.crypto) ? i.crypto : {};
  const ton = isObj(cr.ton) ? cr.ton : {};
  const usdt = isObj(cr.usdt) ? cr.usdt : {};
  const stars = isObj(i.stars) ? i.stars : {};

  const networks: CryptoNetwork[] = Array.isArray(usdt.networks)
    ? usdt.networks
        .filter(isObj)
        .slice(0, 20)
        .map((n, idx) => ({
          id: str(n.id, `NET${idx + 1}`, 30).toUpperCase().replace(/[^A-Z0-9_-]/g, '') || `NET${idx + 1}`,
          name: str(n.name, `Network ${idx + 1}`, 60),
          address: str(n.address, '', 200),
          enabled: bool(n.enabled, true),
        }))
    : d.crypto.usdt.networks;

  return {
    bank: { enabled: bool(bank.enabled, d.bank.enabled) },
    binance: {
      enabled: bool(bin.enabled, d.binance.enabled),
      payId: str(bin.payId, d.binance.payId, 60),
      payName: str(bin.payName, d.binance.payName, 60),
      qrLink: str(bin.qrLink, d.binance.qrLink, 300),
      currency: str(bin.currency, d.binance.currency, 10).toUpperCase() || d.binance.currency,
      lkrRate: rate(bin.lkrRate, d.binance.lkrRate),
    },
    crypto: {
      enabled: bool(cr.enabled, d.crypto.enabled),
      ton: {
        enabled: bool(ton.enabled, d.crypto.ton.enabled),
        address: str(ton.address, d.crypto.ton.address, 200),
        lkrRate: rate(ton.lkrRate, d.crypto.ton.lkrRate),
      },
      usdt: {
        enabled: bool(usdt.enabled, d.crypto.usdt.enabled),
        lkrRate: rate(usdt.lkrRate, d.crypto.usdt.lkrRate),
        networks,
      },
    },
    stars: { enabled: bool(stars.enabled, d.stars.enabled) },
  };
}

/** Returns a list of human-readable problems, empty when the settings can be saved. */
export function validatePaymentSettings(s: PaymentSettings): string[] {
  const errors: string[] = [];
  if (s.binance.enabled) {
    if (!s.binance.payId) errors.push('Binance Pay: Pay ID is required');
    if (!s.binance.qrLink) errors.push('Binance Pay: QR link is required');
  }
  if (s.crypto.enabled) {
    if (s.crypto.ton.enabled && !s.crypto.ton.address) errors.push('Crypto: TON address is required');
    if (s.crypto.usdt.enabled) {
      const live = s.crypto.usdt.networks.filter((n) => n.enabled);
      if (live.length === 0) errors.push('Crypto: turn on at least one USDT network');
      live.filter((n) => !n.address).forEach((n) => errors.push(`Crypto: ${n.name} needs an address`));
      const ids = s.crypto.usdt.networks.map((n) => n.id);
      if (new Set(ids).size !== ids.length) errors.push('Crypto: two USDT networks have the same ID');
    }
    if (!s.crypto.ton.enabled && !s.crypto.usdt.enabled) errors.push('Crypto: turn on TON or USDT, or turn Crypto off');
  }
  if (!s.bank.enabled && !s.binance.enabled && !s.crypto.enabled && !s.stars.enabled) {
    errors.push('At least one payment method must stay on');
  }
  return errors;
}

export async function getPaymentSettings(): Promise<PaymentSettings> {
  const row = await prisma.setting.findUnique({ where: { key: PAYMENT_SETTINGS_KEY } });
  if (!row) return DEFAULT_PAYMENT_SETTINGS;
  try {
    return normalizePaymentSettings(JSON.parse(row.value));
  } catch {
    return DEFAULT_PAYMENT_SETTINGS;
  }
}

export async function savePaymentSettings(s: PaymentSettings): Promise<void> {
  const value = JSON.stringify(s);
  await prisma.setting.upsert({
    where: { key: PAYMENT_SETTINGS_KEY },
    update: { value },
    create: { key: PAYMENT_SETTINGS_KEY, value },
  });
}

export function isMethodEnabled(s: PaymentSettings, method: string): boolean {
  switch (method) {
    case 'BANK': return s.bank.enabled;
    case 'BINANCE': return s.binance.enabled;
    case 'CRYPTO': return s.crypto.enabled;
    case 'STARS': return s.stars.enabled;
    default: return true; // WALLET and anything else is not controlled here
  }
}
