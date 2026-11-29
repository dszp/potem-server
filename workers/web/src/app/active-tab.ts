// One active tab (a web host file: it uses Web Locks). Design:
// docs/superpowers/specs/2026-11-29-web-m5-offline-design.md, "Several tabs".
//
// The tab holding the Web Lock `potem-active` is the only one that opens the
// database, pulls and sends edits. Another tab shows "Potem is open in another
// tab." with Use here, which posts `{ type: "step_aside" }` on the
// potem-session channel and waits for the lock. The holder flushes, stops,
// closes its database and releases (stepAside); a tab that closes releases on
// its own. Without Web Locks every tab is active, as before.

export interface ActiveTab {
  /** Resolves true once this tab holds the lock; false when another tab holds it. Never waits for another tab. */
  claim(): Promise<boolean>;
  /** Asks the holder to step aside, then waits for the lock. */
  takeOver(): Promise<void>;
  /** Called in the holder when another tab asks; the app flushes (up to 3 s), closes the socket and the database, then calls release(). */
  onStepAside(cb: () => void): () => void;
  release(): void;
}

const LOCK = "potem-active";
const STEP_ASIDE = "step_aside";

export function createActiveTab(env: { locks: LockManager | null; channel: BroadcastChannel | null }): ActiveTab {
  const { locks, channel } = env;
  const callbacks = new Set<() => void>();
  // Resolving it ends the lock callback, which releases the lock.
  let releaseLock: (() => void) | null = null;
  // Set when this hold has been asked to step aside: later asks wait for the release.
  let asked = false;
  // Set once a callback has heard the ask; an ask that came before any listener waits for the first.
  let heard = false;

  /** Holds the lock until release(); `granted` hears whether it was given. */
  function hold(lock: Lock | null, granted: (got: boolean) => void): Promise<void> | undefined {
    if (lock === null) {
      granted(false);
      return undefined;
    }
    asked = false;
    heard = false;
    const held = new Promise<void>((resolve) => (releaseLock = resolve));
    granted(true);
    return held;
  }

  if (locks) {
    channel?.addEventListener("message", (e: MessageEvent) => {
      const data = e.data as { type?: unknown } | null;
      if (typeof data !== "object" || data === null || data.type !== STEP_ASIDE) return;
      if (releaseLock === null || asked) return;
      asked = true;
      heard = callbacks.size > 0;
      for (const cb of [...callbacks]) cb();
    });
  }

  return {
    claim() {
      if (!locks) return Promise.resolve(true);
      return new Promise<boolean>((resolve) => {
        locks.request(LOCK, { ifAvailable: true }, (lock) => hold(lock, resolve)).catch((e: unknown) => {
          // A browser that refuses the request (blocked storage) runs this tab as before.
          console.warn("could not claim the active tab", e);
          resolve(true);
        });
      });
    },
    takeOver() {
      if (!locks) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        locks.request(LOCK, (lock) => hold(lock, () => resolve())).catch(reject);
        // After the request, so this tab is in line before the holder lets go.
        channel?.postMessage({ type: STEP_ASIDE });
      });
    },
    onStepAside(cb) {
      callbacks.add(cb);
      // The page listens once its storage and outbox exist; an ask made while it was starting is kept for it.
      if (asked && !heard && releaseLock !== null) {
        heard = true;
        cb();
      }
      return () => callbacks.delete(cb);
    },
    release() {
      const r = releaseLock;
      releaseLock = null;
      r?.();
    },
  };
}

export interface StepAsideSteps {
  /** Gives unsent edits their chance to go (flushWithin); never rejects. */
  flush(): Promise<void>;
  /** Stops the outbox, live sync and the session watch. */
  stop(): void;
  /** Closes the database; stored edits stay for the next tab. */
  close(): Promise<void>;
  release(): void;
  /** Shows "Potem is open in another tab." */
  show(): void;
  log?: (e: unknown) => void;
}

/**
 * The holder's side of a takeover, each step after the last has finished:
 * the next tab opens the database only once this one has closed it. A close
 * or stop that throws still releases, so the other tab isn't left waiting.
 */
export async function stepAside(steps: StepAsideSteps): Promise<void> {
  const log = steps.log ?? ((e: unknown) => console.warn("could not step aside cleanly", e));
  await steps.flush();
  // A stop or close that throws must not keep the lock: the other tab would wait for good.
  try {
    steps.stop();
  } catch (e) {
    log(e);
  }
  try {
    await steps.close();
  } catch (e) {
    log(e);
  }
  steps.release();
  steps.show();
}
