// The page's side of the BFF session (workers/web/src/bff/api.ts): reading it,
// refreshing it, signing out, and telling the other tabs.
//
// Refresh is serialized twice. Within the page, concurrent callers share one
// in-flight POST. Across tabs, the POST runs under the Web Lock
// "potem-refresh", so a second tab waits for the first and then sends a POST
// the BFF answers as a no-op (the session is no longer due), or nothing, if
// the page signed out while it waited. Two tabs
// rotating from the same refresh token at once could leave the browser
// holding a superseded one (the BFF's comment explains how).
//
// The page also ends the session on its own, without the network: /bff/session
// says when the session ends (expires_at) and how long it may sit idle
// (idle_minutes), and watchSession signs out at whichever comes first, even
// offline or after a back-forward cache restore. Activity is shared across
// tabs on the same channel, since the BFF's idle timer is one per browser. It
// also refreshes the access token at refresh_at, so a plain navigation (an
// attachment download) never meets an expired one.
//
// Signing out happens once per page: the mirror is cleared and sealed (no
// later page applies), the other tabs are
// told on BroadcastChannel("potem-session"), and the listeners run. The end
// carries a reason: "signed_out" only for the person's own sign-out (logout(),
// here or in another tab), "expired" for everything else, which keeps unsent
// edits in storage. A tab that
// hears it from another does the same without posting again. A page that
// signed out stays signed out: signing in again is a navigation to
// /auth/login, which loads a fresh page.

import type { MirrorStore } from "../sync/store.ts";
import { NetworkError, type SignOutReason, noAnswer } from "./host.ts";
import type { Deadlines } from "./offline.ts";

/** GET /bff/session. Times are epoch seconds on the BFF's clock; `now` is that clock when it answered. */
export type SessionInfo =
  | { signed_in: false }
  | { signed_in: true; expires_at: number; idle_minutes: number; refresh_at: number; now: number; data_key: string };

/** The session's deadlines in this device's epoch milliseconds, and the idle limit. */
export type SessionLimits = { endsAt: number; refreshAt: number; idleMs: number };

/** The part of navigator.locks the refresh uses. */
export interface LockRequester {
  request<T>(name: string, cb: () => Promise<T>): Promise<T>;
}

/**
 * What an answer to POST /auth/logout means. handleLogout (src/bff/auth.ts)
 * answers 204 with the cookie cleared, and a 401 {"error":"signed_out"} means
 * no session was left: both are "confirmed". Any other 4xx or 5xx is the BFF
 * refusing ("refused"): the session goes on. A redirect (the request is sent
 * with `redirect: "manual"`, so it arrives as an opaqueredirect) or a 2xx
 * other than 204 isn't the BFF's answer, for instance Cloudflare Access in
 * front of it ("unconfirmed"), and counts like no answer at all.
 */
export async function logoutOutcome(res: Response): Promise<"confirmed" | "refused" | "unconfirmed"> {
  if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) return "unconfirmed";
  if (res.status === 204) return "confirmed";
  if (res.status === 401) {
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    return body?.error === "signed_out" ? "confirmed" : "refused";
  }
  return res.ok ? "unconfirmed" : "refused";
}

export interface SessionClient {
  /**
   * GET /bff/session, under the same cross-tab lock as a refresh: the BFF can
   * rewrite the cookie (last_seen) while answering it. Signed out runs the
   * signed-out flow; a server error throws. `activity` sends
   * X-Potem-Activity: 1, the only thing that moves the BFF's idle timer;
   * only watchSession sends it, after user activity.
   */
  current(opts?: { activity?: boolean }): Promise<SessionInfo>;
  /**
   * The data_key from the last signed-in current(): the key the web app's
   * storage is sealed under. null before one and once the session has ended.
   */
  dataKey(): string | null;
  /** The deadlines from the last signed-in current(), or null before one. */
  limits(): SessionLimits | null;
  /** Calls `cb` whenever limits() changes. Returns an unsubscribe. */
  onLimits(cb: () => void): () => void;
  /**
   * For a page that started offline: takes the deadlines the last page saved
   * (offline.ts) as the session's limits and last activity, so the page
   * enforces them and keeps them current without a BFF answer. Does nothing
   * once a real answer set the limits, which replace the seed.
   */
  seedLimits(d: Deadlines): void;
  /**
   * current(), then a refresh when the access token is due. true when the
   * session is usable. Throws when the BFF can't be reached.
   */
  ensureFresh(): Promise<boolean>;
  /** When the person last used this page or another tab, in epoch milliseconds. */
  readonly lastActivity: number;
  /**
   * When this page last reached the BFF's session routes: a signed-in GET
   * /bff/session or a refresh answered 204. watchSession refreshes only after
   * activity since then. Epoch milliseconds.
   */
  readonly lastContact: number;
  /** Records activity now and tells the other tabs. */
  touch(): void;
  /**
   * POST /bff/session/refresh, shared by concurrent callers. true when the
   * session is usable (refreshed, or not yet due); false when it is over, after
   * running the signed-out flow. Any other answer (502 upstream_unavailable,
   * a network error) throws: the session may still be fine.
   */
  refreshOnce(opts?: { force?: boolean }): Promise<boolean>;
  /**
   * POST /auth/logout, then the signed-out flow with reason "signed_out". A
   * POST that gets no answer still runs it, so this device keeps nothing, and
   * sets signedOutLocally. Throws, still signed in, when the server answers
   * with a refusal.
   */
  logout(): Promise<void>;
  /** true when the sign-out got no answer: this device's data is gone, the server's session may not be (web-host.ts keeps it pending). */
  readonly signedOutLocally: boolean;
  /**
   * Runs the signed-out flow with `reason`; later calls do nothing, so the
   * first reason wins. The other tabs are told unless `broadcast` is false,
   * or the limits are the seed's (seedLimits): an end guessed from this
   * device's clock isn't theirs to share.
   */
  markSignedOut(reason?: SignOutReason, opts?: { broadcast?: boolean }): void;
  readonly signedOut: boolean;
  /** null while signed in. */
  readonly signOutReason: SignOutReason | null;
  onSignedOut(cb: (reason: SignOutReason) => void): () => void;
}

export interface SessionOptions {
  store: MirrorStore;
  /** navigator.locks; null runs without the cross-tab lock. */
  locks?: LockRequester | null;
  /** The potem-session channel; null when there is none. */
  channel?: BroadcastChannel | null;
}

const SIGNED_OUT = "signed_out";
const ACTIVITY_MESSAGE = { type: "activity" } as const;
/** Activity is told to the other tabs at most this often. */
const ACTIVITY_BROADCAST_MS = 5_000;
const LOCK = "potem-refresh";
const CSRF_HEADER = { "x-potem": "1" };
const ACTIVITY_HEADER = { "x-potem-activity": "1" };

function defaultLocks(): LockRequester | null {
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  return locks ? { request: (name, cb) => locks.request(name, cb) } : null;
}

function defaultChannel(): BroadcastChannel | null {
  return typeof BroadcastChannel === "function" ? new BroadcastChannel("potem-session") : null;
}

export function createSessionClient(fetchFn: typeof fetch, opts: SessionOptions): SessionClient {
  const { store } = opts;
  const locks = opts.locks === undefined ? defaultLocks() : opts.locks;
  const channel = opts.channel === undefined ? defaultChannel() : opts.channel;
  const listeners = new Set<(reason: SignOutReason) => void>();
  const inflight = new Map<boolean, Promise<boolean>>();
  const limitListeners = new Set<() => void>();
  let signOutReason: SignOutReason | null = null;
  // A logout is in flight: any end of the session meanwhile is the person's
  // own sign-out, whichever request noticed it first.
  let loggingOut = false;
  let limits: SessionLimits | null = null;
  // The limits come from the last page's saved deadlines, not a BFF answer: an end judged from them is this device's guess.
  let seeded = false;
  let dataKey: string | null = null;
  let lastActivity = Date.now();
  let lastBroadcast = 0;
  let lastContact = 0;
  let signedOutLocally = false;

  const underLock = <T,>(cb: () => Promise<T>): Promise<T> => (locks ? locks.request(LOCK, cb) : cb());

  function endSession(broadcast: boolean, reason: SignOutReason): void {
    if (signOutReason !== null) return;
    if (loggingOut) reason = "signed_out";
    signOutReason = reason;
    dataKey = null;
    store.clear();
    store.seal();
    if (broadcast) channel?.postMessage({ type: SIGNED_OUT, reason });
    for (const cb of [...listeners]) cb(reason);
  }

  channel?.addEventListener("message", (e: MessageEvent) => {
    const data = e.data as { type?: unknown; reason?: unknown } | null;
    if (typeof data !== "object" || data === null) return;
    // A message without a valid reason is an expiry: it can't discard another tab's edits.
    if (data.type === SIGNED_OUT) endSession(false, data.reason === "signed_out" ? "signed_out" : "expired");
    else if (data.type === ACTIVITY_MESSAGE.type) lastActivity = Date.now();
  });

  function setLimits(info: Extract<SessionInfo, { signed_in: true }>, receivedAt: number): void {
    // The BFF's times converted to this device's clock, so a skewed clock
    // neither ends the session early nor refreshes in a loop.
    const offsetMs = info.now * 1000 - receivedAt;
    limits = {
      endsAt: info.expires_at * 1000 - offsetMs,
      refreshAt: info.refresh_at * 1000 - offsetMs,
      idleMs: info.idle_minutes * 60_000,
    };
    seeded = false;
    for (const cb of [...limitListeners]) cb();
  }

  async function post(force: boolean): Promise<boolean> {
    const headers: Record<string, string> = force ? { ...CSRF_HEADER, "x-potem-force": "1" } : CSRF_HEADER;
    const res = await fetchFn("/bff/session/refresh", { method: "POST", headers }).catch((e: unknown) => {
      throw noAnswer(e);
    });
    if (res.status === 204) {
      lastContact = Date.now();
      return true;
    }
    const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
    if (res.status === 401 && body?.error === "signed_out") {
      endSession(true, "expired");
      return false;
    }
    throw new Error(`session refresh failed: ${res.status}${typeof body?.error === "string" ? ` ${body.error}` : ""}`);
  }

  async function current({ activity = false } = {}): Promise<SessionInfo> {
    const res = await underLock(() =>
      (activity ? fetchFn("/bff/session", { headers: ACTIVITY_HEADER }) : fetchFn("/bff/session")).catch((e: unknown) => {
        throw noAnswer(e);
      }),
    );
    if (!res.ok) throw new Error(`session check failed: ${res.status}`);
    const info = (await res.json()) as SessionInfo;
    if (info.signed_in !== true) {
      endSession(true, "expired");
      return { signed_in: false };
    }
    lastContact = Date.now();
    // An answer that arrives after the session ended (another tab's sign-out
    // meanwhile) doesn't bring the key back.
    if (signOutReason === null) dataKey = info.data_key;
    setLimits(info, Date.now());
    return info;
  }

  function refreshOnce({ force = false } = {}): Promise<boolean> {
    if (signOutReason !== null) return Promise.resolve(false);
    let p = inflight.get(force);
    if (!p) {
      p = underLock(() => (signOutReason !== null ? Promise.resolve(false) : post(force))).finally(() => inflight.delete(force));
      inflight.set(force, p);
    }
    return p;
  }

  return {
    current,
    refreshOnce,

    limits: () => limits,

    dataKey: () => dataKey,

    onLimits(cb) {
      limitListeners.add(cb);
      return () => limitListeners.delete(cb);
    },

    seedLimits(d) {
      if (limits !== null || signOutReason !== null) return;
      // No refresh is due: refreshAt is never, since refreshing needs the BFF.
      limits = { endsAt: d.endsAt, refreshAt: Infinity, idleMs: d.idleMs };
      seeded = true;
      lastActivity = Math.min(Date.now(), d.idleEnd - d.idleMs);
      for (const cb of [...limitListeners]) cb();
    },

    async ensureFresh() {
      const info = await current();
      if (!info.signed_in) return false;
      return Date.now() >= limits!.refreshAt ? refreshOnce() : true;
    },

    get lastActivity() {
      return lastActivity;
    },

    get lastContact() {
      return lastContact;
    },

    touch() {
      lastActivity = Date.now();
      if (lastActivity - lastBroadcast < ACTIVITY_BROADCAST_MS) return;
      lastBroadcast = lastActivity;
      channel?.postMessage(ACTIVITY_MESSAGE);
    },

    async logout() {
      loggingOut = true;
      try {
        const res = await fetchFn("/auth/logout", { method: "POST", headers: CSRF_HEADER, redirect: "manual" }).catch(
          (e: unknown) => {
            throw noAnswer(e);
          },
        );
        const outcome = await logoutOutcome(res);
        if (outcome === "refused") throw new Error(`sign-out failed: ${res.status}`);
        // Not the BFF's answer: like no answer, the server's session may go on.
        if (outcome === "unconfirmed") throw new NetworkError(new Error(`sign-out not confirmed: ${res.type === "opaqueredirect" ? "redirect" : res.status}`));
      } catch (e) {
        // No answer (offline): the person asked to sign out, so this device
        // keeps nothing; the server's session ends at its own deadline, or at
        // the next sign-out that reaches it.
        if (e instanceof NetworkError) {
          signedOutLocally = signOutReason === null;
          endSession(true, "signed_out");
          return;
        }
        loggingOut = false;
        throw e;
      }
      endSession(true, "signed_out");
    },

    get signedOutLocally() {
      return signedOutLocally;
    },

    markSignedOut: (reason = "expired", opts) => endSession(opts?.broadcast !== false && !seeded, reason),

    get signedOut() {
      return signOutReason !== null;
    },

    get signOutReason() {
      return signOutReason;
    },

    onSignedOut(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}

const ACTIVITY_INTERVAL_MS = 60_000;
const ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;
/** The soonest a refresh is tried again after one that left refresh_at in the past. */
const REFRESH_RETRY_MS = 30_000;
/** How long a page that became visible waits for other tabs' queued messages before its idle check. */
const VISIBLE_SETTLE_MS = 250;

type WatchedSession = Pick<
  SessionClient,
  | "current"
  | "refreshOnce"
  | "limits"
  | "onLimits"
  | "lastActivity"
  | "lastContact"
  | "touch"
  | "markSignedOut"
  | "signedOut"
>;


const MAX_TIMER_MS = 2 ** 31 - 1;
/**
 * Runs the session's clock while the page is open:
 *
 * - Signs out at the session's end or after idle_minutes without activity,
 *   on a timer and again whenever the page becomes visible or comes back from
 *   the back-forward cache (timers stall while a device sleeps). No request.
 * - Refreshes the access token at refresh_at, then reads the session again
 *   for the next refresh_at, but only after activity since the page last
 *   reached the BFF: an unattended page has no use for a fresh token, and
 *   skipping the refresh saves the requests. (A refresh doesn't move the
 *   BFF's idle timer, so one that does run can't keep a session alive.)
 * - Keeps the BFF's idle timer alive: pointer, wheel, touch and keyboard input
 *   and the page becoming visible (250 ms after, see onVisible) count as
 *   activity, and a GET /bff/session with X-Potem-Activity: 1 (the only
 *   request that moves the BFF's timer) reports it. The first activity is
 *   reported at once; activity within the next minute is reported when that
 *   minute ends, so the last activity always reaches the BFF within a minute
 *   and the BFF's idle deadline never falls more than a minute short of the
 *   page's.
 *
 * Every event checks the deadlines before it counts as activity, so a tab
 * reopened after the idle limit signs out. Returns a function that stops it.
 */
export function watchSession(
  session: WatchedSession,
  env: {
    target: EventTarget;
    doc: EventTarget & { visibilityState: DocumentVisibilityState };
    /** Receives pageshow. */
    win: EventTarget;
    /**
     * Saves the deadlines for an offline start. Called when watching starts,
     * on each limits change (at most once a minute) and with every activity
     * report, before it goes out: activity offline still moves the idle end.
     */
    saveDeadlines?: (d: Deadlines) => void;
  },
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let refreshing = false;
  let lastRefreshTry = -Infinity;

  let lastSave = -Infinity;
  let lastSavedEnd = Infinity;
  const saveDeadlines = (throttled: boolean) => {
    const limits = session.limits();
    if (!env.saveDeadlines || !limits || stopped || session.signedOut) return;
    const now = Date.now();
    // An earlier absolute end is saved at once (more than the BFF-clock
    // rounding): waiting could lose it to an offline start.
    const earlier = limits.endsAt < lastSavedEnd - 1000;
    if (throttled && !earlier && now - lastSave < ACTIVITY_INTERVAL_MS) return;
    lastSave = now;
    lastSavedEnd = limits.endsAt;
    env.saveDeadlines({ endsAt: limits.endsAt, idleEnd: session.lastActivity + limits.idleMs, idleMs: limits.idleMs });
  };

  // Trailing edge: activity inside the minute after a report waits for its
  // end rather than being dropped.
  let lastReport = -Infinity;
  let reportTimer: ReturnType<typeof setTimeout> | undefined;
  const report = () => {
    reportTimer = undefined;
    if (stopped || session.signedOut) return;
    lastReport = Date.now();
    saveDeadlines(false); // before the request: offline, it fails
    session.current({ activity: true }).catch((e: unknown) => console.warn("session check failed", e));
  };
  const checkServer = () => {
    if (reportTimer !== undefined) return;
    const wait = lastReport + ACTIVITY_INTERVAL_MS - Date.now();
    if (wait <= 0) report();
    else reportTimer = setTimeout(report, wait);
  };

  /** Signs out when a deadline has passed, refreshes when one is due, then re-arms. */
  function check(): void {
    clearTimeout(timer);
    if (stopped || session.signedOut) return;
    const limits = session.limits();
    if (!limits) return;
    const now = Date.now();
    if (now >= limits.endsAt || now - session.lastActivity >= limits.idleMs) {
      session.markSignedOut("expired");
      return;
    }
    // Without activity since the last contact, no refresh: the next activity
    // event runs this check again.
    const active = session.lastActivity > session.lastContact;
    const refreshAt = active ? Math.max(limits.refreshAt, lastRefreshTry + REFRESH_RETRY_MS) : Infinity;
    if (now >= refreshAt && !refreshing) {
      refreshing = true;
      lastRefreshTry = now;
      session
        .refreshOnce()
        .then((ok) => (ok ? session.current() : undefined))
        .catch((e: unknown) => console.warn("session refresh failed", e))
        .finally(() => {
          refreshing = false;
          check();
        });
      return;
    }
    const next = Math.min(limits.endsAt, session.lastActivity + limits.idleMs, refreshing ? Infinity : refreshAt);
    // A browser runs a timer longer than 2^31-1 ms (about 24.8 days) at once,
    // which would spin this check; a capped wait just re-arms when it fires.
    timer = setTimeout(check, Math.min(Math.max(0, next - now), MAX_TIMER_MS));
  }

  const onActivity = () => {
    check(); // with the old activity time: a deadline that passed meanwhile signs out
    if (session.signedOut) return;
    session.touch();
    checkServer();
    check(); // re-armed for the new idle deadline, and a refresh that waited on activity
  };
  // A tab the browser froze while hidden gets the other tabs' queued
  // activity messages just after visibilitychange. Checking at once would
  // sign it out on an idle deadline that activity elsewhere already moved,
  // so the check waits a moment for them.
  let visibleTimer: ReturnType<typeof setTimeout> | undefined;
  const onVisible = () => {
    clearTimeout(visibleTimer);
    if (env.doc.visibilityState !== "visible") return;
    visibleTimer = setTimeout(() => {
      if (!stopped && env.doc.visibilityState === "visible") onActivity();
    }, VISIBLE_SETTLE_MS);
  };
  const onPageShow = (e: Event) => {
    if ((e as PageTransitionEvent).persisted) check();
  };

  for (const type of ACTIVITY_EVENTS) env.target.addEventListener(type, onActivity, { passive: true });
  env.doc.addEventListener("visibilitychange", onVisible);
  env.win.addEventListener("pageshow", onPageShow);
  const stopLimits = session.onLimits(() => {
    saveDeadlines(true);
    check();
  });
  saveDeadlines(true);
  check();
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(reportTimer);
    clearTimeout(visibleTimer);
    stopLimits();
    for (const type of ACTIVITY_EVENTS) env.target.removeEventListener(type, onActivity);
    env.doc.removeEventListener("visibilitychange", onVisible);
    env.win.removeEventListener("pageshow", onPageShow);
  };
}
