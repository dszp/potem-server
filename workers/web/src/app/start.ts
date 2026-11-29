// The page's start: show saved data at once, then reach the network. Design:
// docs/superpowers/specs/2026-11-29-web-m5-offline-design.md, "Start-up".
//
// main.tsx hydrates the mirror and the outbox from what storage saved before
// anything renders. Saved data from an offline open is trusted only once its
// key check settles (OpenedStorage.keyCheck), so nothing reaches the server
// before that: the first pull waits for check() in createStart, and the
// outbox's and uploader's sends wait for ready().

import { type KeyCheck, type OpenedStorage, type Session, SignedOutError } from "./host.ts";
import type { Loader } from "./loader.ts";

/**
 * What the key check means for this page. "ok": the saved data is this
 * server's (re-keyed included). "unreachable": no network answer yet.
 * "failed": storage can't be used on this page. "switching": the database was
 * another server's and the page is being replaced.
 */
export type Verdict = "ok" | "unreachable" | "failed" | "switching";

export interface StorageGate {
  /** Rechecks while the check is unsettled, then says what it means. Never rejects. */
  check(): Promise<Verdict>;
  /** Resolves once the check is "ok"; stays pending for every other outcome. */
  ready(): Promise<void>;
}

export interface StorageGateDeps {
  /** null when the page runs without storage: nothing to check. */
  opened: Pick<OpenedStorage, "keyCheck" | "recheck"> | null;
  /** Where the browser's "online" event fires: each one rechecks. */
  online: EventTarget;
  /** The re-key dropped the saved rows from storage; the mirror must drop them too. Called once. */
  onRekeyed(): void;
  /**
   * The database was another server's and potem-<new id> replaced it: drop
   * everything shown or queued from the old server, acknowledge, and start
   * again from the new database. Called once.
   */
  onServerChanged(): void;
}

const never = new Promise<never>(() => {});

export function createStorageGate(deps: StorageGateDeps): StorageGate {
  const { opened } = deps;
  if (opened === null) return { check: async () => "ok", ready: async () => {} };

  // keyCheck waits for a network answer; this listener is what supplies one
  // when the page started offline. Once settled, recheck() returns at once.
  deps.online.addEventListener("online", () => void opened.recheck());

  const meaning = (c: KeyCheck): Verdict => {
    switch (c.status) {
      case "same":
        return "ok";
      case "rekeyed":
        deps.onRekeyed();
        return "ok";
      case "wrong_server":
        if (!c.switched) return "failed";
        deps.onServerChanged();
        return "switching";
      default:
        // "failed"; keyCheck never settles "unchecked".
        return "failed";
    }
  };
  // Handled once, whoever triggered the answer (start, the online event, or
  // open-storage's own first recheck).
  const verdict = opened.keyCheck.then(meaning).catch((e: unknown) => {
    console.warn("storage key check failed", e);
    return "failed" as const;
  });

  return {
    async check() {
      const c = await opened.recheck().catch((): KeyCheck => ({ status: "failed" }));
      if (c.status === "unchecked") return "unreachable";
      return verdict;
    },
    ready: () => verdict.then((v) => (v === "ok" ? undefined : never)),
  };
}

/** What the page shows while it starts. The signed-out state comes from the session's own listener. */
export type StartState =
  | { status: "loading" }
  /** offline: the saved data is shown and the network hasn't answered. */
  | { status: "ready"; offline: boolean }
  /** reload: storage can't be used on this page, so trying again means a page load. */
  | { status: "error"; reload: boolean };

export interface StartDeps {
  session: Pick<Session, "ensureFresh" | "signedOut">;
  loader: Pick<Loader, "load" | "hydrated">;
  gate: Pick<StorageGate, "check">;
}

export interface Start {
  /** One attempt to reach the network and load; a call while one runs joins it. Never rejects. */
  run(): Promise<void>;
}

/**
 * Starts the page, reporting each state to `show`. A hydrated page shows its
 * saved data before the network answers, and a network failure keeps it
 * shown, offline, instead of the error page. Without saved rows it is
 * loading, then ready or the error page, as before saved data existed. The
 * first pull goes only after the key check passed.
 */
export function createStart(deps: StartDeps, show: (s: StartState) => void): Start {
  const { session, loader, gate } = deps;
  let shown: StartState | null = null;
  let running: Promise<void> | null = null;
  const set = (s: StartState) => {
    if (session.signedOut) return;
    shown = s;
    show(s);
  };

  async function attempt(): Promise<void> {
    if (session.signedOut) return;
    // A retry keeps the offline state on screen until it has an answer.
    if (!loader.hydrated()) set({ status: "loading" });
    else if (shown?.status !== "ready") set({ status: "ready", offline: false });
    try {
      if (!(await session.ensureFresh())) return; // the session's listener shows signed out
      const verdict = await gate.check();
      if (verdict === "switching") return;
      if (verdict === "failed") {
        set({ status: "error", reload: true });
        return;
      }
      if (verdict === "unreachable") throw new Error("the server didn't answer the storage check");
      await loader.load();
      set({ status: "ready", offline: false });
    } catch (e) {
      if (e instanceof SignedOutError || session.signedOut) return;
      // Read again: a re-key during the check emptied the mirror.
      if (loader.hydrated()) {
        console.warn("offline: showing saved data", e);
        set({ status: "ready", offline: true });
      } else {
        console.error("loading failed", e);
        set({ status: "error", reload: false });
      }
    }
  }

  return {
    run() {
      running ??= attempt().finally(() => {
        running = null;
      });
      return running;
    },
  };
}
