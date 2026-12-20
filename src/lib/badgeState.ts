// Shared rules for "is this Super Badge on?" — used by the badge, auth and order code.
//
// A renewal paid by bank, Binance or crypto is stored on the same row as PENDING_PAYMENT while an admin
// reviews it, but keeps its current expiresAt, so the holder keeps their perks meanwhile.
// A first-time request is PENDING_PAYMENT with expiresAt = 1970, so it is never "live".

type BadgeRow = { status: string; expiresAt: Date };

export function addDays(from: Date, days: number): Date {
  const d = new Date(from);
  d.setDate(d.getDate() + days);
  return d;
}

/** Perks are on: active (or renewal under review) and not past its expiry. */
export function isBadgeLive(badge: BadgeRow | null | undefined, now = new Date()): boolean {
  return !!badge && (badge.status === 'ACTIVE' || badge.status === 'PENDING_PAYMENT') && badge.expiresAt > now;
}

/** A bank renewal is waiting for an admin while the current badge is still running. */
export function isRenewalPending(badge: BadgeRow | null | undefined, now = new Date()): boolean {
  return !!badge && badge.status === 'PENDING_PAYMENT' && badge.expiresAt > now;
}

/** What the website gets as user.superBadge: only live badges, always reported as ACTIVE. */
export function clientBadge<T extends BadgeRow & { id: string }>(badge: T | null | undefined) {
  if (!badge || !isBadgeLive(badge)) return undefined;
  return { id: badge.id, status: 'ACTIVE' as const, expiresAt: badge.expiresAt, renewalPending: isRenewalPending(badge) };
}
