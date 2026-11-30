// Live updates: the server's push socket (sync/push.ts; on the web, through
// the BFF relay) says when to pull, and the 30-second poll (watchVisiblePoll) covers the
// times it can't: while connecting, after a drop, on the Vite dev server
// (which has no socket), or when the relay or the server is down.

import { type Cancel, type PushState, type SocketLike, createPush } from "../sync/push.ts";
import { type Loader, watchVisiblePoll } from "./loader.ts";
import { type Session, SignedOutError } from "./host.ts";

export interface LiveDeps {
  loader: Pick<Loader, "reload" | "pullAfter">;
  session: Pick<Session, "ensureFresh" | "onSignedOut" | "signedOut">;
  doc: EventTarget & { visibilityState: string };
  /** A new push socket (the host's openSocket). */
  openSocket(): SocketLike;
  /**
   * A page hidden this long closes its socket; showing it again reconnects.
   * null keeps it open.
   */
  hiddenCloseMs: number | null;
  schedule(fn: () => void, ms: number): Cancel;
  /** In [0, 1), for the reconnect jitter. */
  random(): number;
  log(event: string): void;
  /** Called at each hello: the server answered, so a start that failed can retry. */
  onHello?: () => void;
  /** Where the browser's "online" event fires: a socket waiting to reconnect connects now. */
  online: EventTarget;
}

/**
 * Keeps the mirror current while the page is ready:
 *
 * - A hello or changed notice pulls (loader.pullAfter, so the pull starts
 *   after one in flight and sees the change). Notices that arrive while that
 *   pull is pending collapse into one more pull when it settles, so the last
 *   change is never dropped and a burst costs two pulls, not one per notice.
 * - The poll runs only while the socket isn't open. It is started and stopped
 *   rather than paused: a fresh start waits 30 s, and the socket's notices
 *   covered the time before the drop.
 * - A 4001 close means the relay or server wants the session checked:
 *   ensureFresh reads the session and refreshes when the access token is due.
 *   A session that is gone has already run the sign-out flow by then. This
 *   refresh is automatic, so it can't keep an unattended session alive: only
 *   a session read that reports activity moves the BFF's idle timer
 *   (bff/api.ts).
 * - Hidden for hiddenCloseMs closes the socket; visible again reconnects, and
 *   the hello pulls. With null, a hidden page keeps its socket.
 * - Sign-out, here or in another tab, stops everything.
 *
 * Returns a function that stops it.
 */
export function watchLive(deps: LiveDeps): () => void {
  const { loader, session, doc, hiddenCloseMs } = deps;
  let stopped = false;
  let stopPoll: (() => void) | null = null;
  let hiddenTimer: Cancel | null = null;
  let pushRunning = false;
  let pulling = false;
  let dirty = false;

  const pull = () => {
    if (stopped) return;
    if (pulling) {
      dirty = true;
      return;
    }
    pulling = true;
    loader
      .pullAfter()
      .catch((e: unknown) => {
        if (e instanceof SignedOutError) return; // sign-out stops everything anyway
        console.warn("pull on push notice failed", e);
      })
      .finally(() => {
        pulling = false;
        if (dirty) {
          dirty = false;
          pull();
        }
      });
  };

  const onState = (s: PushState) => {
    if (stopped) return;
    if (s === "open") {
      stopPoll?.();
      stopPoll = null;
    } else {
      stopPoll ??= watchVisiblePoll(loader, doc);
    }
  };

  const push = createPush({
    open: deps.openSocket,
    schedule: deps.schedule,
    random: deps.random,
    onHello: () => {
      pull();
      deps.onHello?.();
    },
    onChanged: pull,
    onSessionCheck: async () => {
      if (await session.ensureFresh()) return "ok";
      stop();
      return "signed_out";
    },
    onState,
    log: deps.log,
  });

  // The reconnect backoff reaches 30 s while offline; the online event cuts it
  // short. The hello that follows pulls, and the page sends waiting edits.
  const onOnline = () => {
    if (!stopped && pushRunning) push.retryNow();
  };

  const startPush = () => {
    pushRunning = true;
    push.start();
  };

  const onVisibility = () => {
    if (stopped) return;
    if (doc.visibilityState === "visible") {
      hiddenTimer?.();
      hiddenTimer = null;
      if (!pushRunning) startPush();
    } else if (pushRunning && hiddenTimer === null && hiddenCloseMs !== null) {
      hiddenTimer = deps.schedule(() => {
        hiddenTimer = null;
        pushRunning = false;
        push.stop();
      }, hiddenCloseMs);
    }
  };

  function stop() {
    if (stopped) return;
    stopped = true;
    stopSignedOut();
    doc.removeEventListener("visibilitychange", onVisibility);
    deps.online.removeEventListener("online", onOnline);
    hiddenTimer?.();
    hiddenTimer = null;
    push.stop();
    stopPoll?.();
    stopPoll = null;
  }

  const stopSignedOut = session.onSignedOut(stop);
  if (session.signedOut) {
    stop();
    return stop;
  }
  doc.addEventListener("visibilitychange", onVisibility);
  deps.online.addEventListener("online", onOnline);
  startPush();
  onVisibility(); // a page that loads hidden starts its hiddenCloseMs now
  return stop;
}
