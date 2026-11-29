// Offline state, and the session deadlines the page saves for an offline start.
// Design: docs/superpowers/specs/2026-11-29-web-m5-offline-design.md,
// "A lapsed session" and "Offline in the UI".

/**
 * When this session ends, in epoch milliseconds on this device's clock: the
 * absolute end, and the idle end (the last activity plus the idle limit). The
 * page saves them (meta "deadlines") because an offline start has no BFF to ask.
 */
export interface Deadlines {
  endsAt: number;
  idleEnd: number;
}

/** The storage meta name the deadlines are saved under. */
export const DEADLINES_META = "deadlines";

/** Whether either deadline has been reached at `now`. */
export function lapsedAt(d: Deadlines, now: number): boolean {
  return now >= d.endsAt || now >= d.idleEnd;
}

/** The saved deadlines, or null for a missing or malformed value (which doesn't lapse a session). */
export function parseDeadlines(raw: string | null): Deadlines | null {
  if (raw === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const { endsAt, idleEnd } = v as Record<string, unknown>;
  if (typeof endsAt !== "number" || !Number.isFinite(endsAt) || typeof idleEnd !== "number" || !Number.isFinite(idleEnd)) return null;
  return { endsAt, idleEnd };
}

export interface Connectivity {
  /** The browser says it is online and the last pull wasn't refused for lack of a network. */
  online(): boolean;
  /** Calls `fn` when online() may have changed. Returns an unsubscribe. */
  subscribe(fn: () => void): () => void;
  /** The loader says whether its last pull reached the server. */
  reportPull(ok: boolean): void;
}

/**
 * The page's one answer to "are we online": navigator.onLine, which only
 * knows the device has a link, and the loader's last pull, which knows
 * whether the server answered.
 */
export function createConnectivity(env: { win: EventTarget & { navigator: { onLine: boolean } } }): Connectivity {
  const { win } = env;
  const listeners = new Set<() => void>();
  let pullOk = true;
  const online = () => win.navigator.onLine && pullOk;
  let last = online();
  const changed = () => {
    const now = online();
    if (now === last) return;
    last = now;
    for (const fn of [...listeners]) fn();
  };
  win.addEventListener("online", changed);
  win.addEventListener("offline", changed);
  return {
    online,
    subscribe(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    reportPull(ok) {
      pullOk = ok;
      changed();
    },
  };
}
