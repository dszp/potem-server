// The page's side of the service worker (public/sw.js): registers it and
// tells the app when a new version waits. A web host file: the app reaches it
// only through AppDeps.updates.

import type { UpdateWatch } from "./views/Notice.tsx";

/**
 * Registers /sw.js and calls `onUpdate` with the worker waiting to take over,
 * whether it was already waiting at page load or finishes installing later.
 * The very first install isn't an update: no worker controls the page yet.
 * Does nothing where the browser has no service workers; a refused
 * registration only logs, since the app works without one.
 */
export function registerServiceWorker(nav: Navigator, onUpdate: (waiting: ServiceWorker) => void): void {
  const sw = nav.serviceWorker;
  if (!sw) return;
  sw.register("/sw.js").then(
    (reg) => {
      if (reg.waiting && sw.controller) onUpdate(reg.waiting);
      reg.addEventListener("updatefound", () => {
        const next = reg.installing;
        if (!next) return;
        next.addEventListener("statechange", () => {
          if (next.state === "installed" && sw.controller) onUpdate(next);
        });
      });
    },
    (e) => console.warn("service worker not registered", e),
  );
}

/** For a page that registers none (the dev server: Vite's module graph and a service worker fight). */
export const NO_UPDATES: UpdateWatch = { ready: () => false, subscribe: () => () => {}, apply() {} };

/**
 * The update state for the app. `apply` tells the waiting worker to take
 * over, and `reload` runs once it controls the page. A control change nobody
 * asked for (a first install claiming the page) never reloads.
 */
export function createUpdates(nav: Navigator, reload: () => void): UpdateWatch {
  let waiting: ServiceWorker | null = null;
  let applying = false;
  const listeners = new Set<() => void>();
  registerServiceWorker(nav, (w) => {
    waiting = w;
    for (const l of [...listeners]) l();
  });
  nav.serviceWorker?.addEventListener("controllerchange", () => {
    if (!applying) return;
    applying = false;
    reload();
  });
  return {
    ready: () => waiting !== null,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    apply() {
      if (!waiting) return;
      // A leave prompt the person cancelled left this page open under a worker
      // that already took over: no controller change is coming, so reload now.
      if (waiting.state === "activated" || nav.serviceWorker?.controller === waiting) {
        reload();
        return;
      }
      applying = true;
      waiting.postMessage({ type: "skip_waiting" });
    },
  };
}
