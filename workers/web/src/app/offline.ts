// Offline state, and the session deadlines the page saves for an offline start.
// Design: docs/superpowers/specs/2026-11-29-web-m5-offline-design.md,
// "A lapsed session" and "Offline in the UI".
//
// The rule for the saved deadlines: they only decide whether saved rows may
// show before the network answers. Only the BFF ends the session, or no answer
// at all once they have passed (or none were saved).

/**
 * When this session ends, in epoch milliseconds on this device's clock: the
 * absolute end, and the idle end (the last activity plus the idle limit). The
 * page saves them (meta "deadlines") because an offline start has no BFF to ask.
 */
export interface Deadlines {
  endsAt: number;
  idleEnd: number;
  /** The idle limit, so an offline page can move idleEnd with its own activity. */
  idleMs: number;
}

/** The storage meta name the deadlines are saved under. */
export const DEADLINES_META = "deadlines";

/** Whether either deadline has been reached at `now`. */
export function lapsedAt(d: Deadlines, now: number): boolean {
  return now >= d.endsAt || now >= d.idleEnd;
}

/** The saved deadlines, or null for a missing or malformed value (which an offline start treats as passed). */
export function parseDeadlines(raw: string | null): Deadlines | null {
  if (raw === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const { endsAt, idleEnd, idleMs } = v as Record<string, unknown>;
  const finite = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
  if (!finite(endsAt) || !finite(idleEnd) || !finite(idleMs)) return null;
  return { endsAt, idleEnd, idleMs };
}

/**
 * What the last read of the server said: "ok"; "network", it never answered
 * (the fetch failed or timed out); "server", it answered with an error.
 */
export type PullResult = "ok" | "network" | "server";

/** "offline": no network. "server": the network is up and the server isn't answering. */
export type ConnectivityState = "online" | "offline" | "server";

/** Whether files can be added, downloaded or previewed: not offline. A server that isn't answering gets uploads that retry on their own. */
export const networkUp = (s: ConnectivityState): boolean => s !== "offline";

export interface Connectivity {
  state(): ConnectivityState;
  /** Calls `fn` when state() may have changed. Returns an unsubscribe. */
  subscribe(fn: () => void): () => void;
  /** The loader says what its last read of the server did. */
  reportPull(result: PullResult): void;
}

/**
 * The page's one answer to "are we online": navigator.onLine, which only
 * knows the device has a link, and the loader's last pull, which knows
 * whether the server answered.
 */
export function createConnectivity(env: { win: EventTarget & { navigator: { onLine: boolean } } }): Connectivity {
  const { win } = env;
  const listeners = new Set<() => void>();
  let last: PullResult = "ok";
  const state = (): ConnectivityState => (!win.navigator.onLine || last === "network" ? "offline" : last === "server" ? "server" : "online");
  let shown = state();
  const changed = () => {
    const now = state();
    if (now === shown) return;
    shown = now;
    for (const fn of [...listeners]) fn();
  };
  win.addEventListener("online", changed);
  win.addEventListener("offline", changed);
  return {
    state,
    subscribe(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    reportPull(result) {
      last = result;
      changed();
    },
  };
}
