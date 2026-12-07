// When the Ninety token can't be used, the adapter stays enabled and stops
// calling Ninety until it can: status.token_needed says why.
//
// expired: the owner's token_expires date has begun. Ninety's tokens expire
// at a time of day the form doesn't hold, so the whole day counts (from 00:00
// UTC, which is that day's start or earlier in the Americas). Nothing is
// retried; the hold ends when the date is later than today, which a new
// token's save requires.
//
// refused: Ninety answered 401, which a revoked token and a transient fault
// both give. A pass tries again every REFUSED_RETRY_MS; the owner's Test
// Token, any settings save, or a new token tries at once.

import type { AdapterStore } from "./ports";

export const TOKEN_HOLD_META = "token_hold";
export const REFUSED_RETRY_MS = 6 * 60 * 60_000;
const DAY_MS = 86_400_000;

export type TokenNeeded = "expired" | "refused";

interface TokenHold {
  reason: TokenNeeded;
  // When the hold began; a warning names its episode by it.
  since: string;
  // refused only: when a pass may try Ninety again.
  retry_at: string | null;
}

// The start of the expiry date (00:00 UTC), or null without a valid date.
export function expiryStart(date: string | null): number | null {
  if (!date) return null;
  const at = Date.parse(`${date}T00:00:00.000Z`);
  return Number.isNaN(at) ? null : at;
}

export function isExpired(date: string | null, now: Date): boolean {
  const at = expiryStart(date);
  return at !== null && now.getTime() >= at;
}

// Whole days from now to the expiry date's start, rounded up; null without a date.
export function daysLeft(date: string | null, now: Date): number | null {
  const at = expiryStart(date);
  return at === null ? null : Math.ceil((at - now.getTime()) / DAY_MS);
}

export async function readHold(store: AdapterStore): Promise<TokenHold | null> {
  const raw = await store.getMeta(TOKEN_HOLD_META);
  return raw ? (JSON.parse(raw) as TokenHold) : null;
}

// Starts a hold, or for refused moves its next try out by REFUSED_RETRY_MS.
// An episode already running keeps its `since`.
export async function hold(store: AdapterStore, reason: TokenNeeded, now: Date): Promise<TokenHold> {
  const was = await readHold(store);
  const next: TokenHold = {
    reason,
    since: was?.reason === reason ? was.since : now.toISOString(),
    retry_at: reason === "refused" ? new Date(now.getTime() + REFUSED_RETRY_MS).toISOString() : null,
  };
  await store.putMeta(TOKEN_HOLD_META, JSON.stringify(next));
  return next;
}

export async function release(store: AdapterStore): Promise<void> {
  if (await store.getMeta(TOKEN_HOLD_META)) await store.putMeta(TOKEN_HOLD_META, "");
}

// The owner asked to try again (Test Token, a save): the next pass calls Ninety.
export async function retrySoon(store: AdapterStore): Promise<void> {
  const h = await readHold(store);
  if (h?.reason === "refused") await store.putMeta(TOKEN_HOLD_META, JSON.stringify({ ...h, retry_at: null }));
}

// Whether a due pass waits: expired while the date has begun, refused until
// its next try. An expired hold whose date has moved on ends here.
export async function passHeld(store: AdapterStore, expires: string | null, now: Date): Promise<boolean> {
  const h = await readHold(store);
  if (!h) return false;
  if (h.reason === "expired") {
    if (isExpired(expires, now)) return true;
    await release(store);
    return false;
  }
  return h.retry_at !== null && now.getTime() < Date.parse(h.retry_at);
}

// status.token_needed.
export async function tokenNeeded(store: AdapterStore, expires: string | null, now: Date): Promise<TokenNeeded | null> {
  if (isExpired(expires, now)) return "expired";
  return (await readHold(store))?.reason === "refused" ? "refused" : null;
}
