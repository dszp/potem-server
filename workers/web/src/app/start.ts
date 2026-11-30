// The page's start: show saved data at once, then reach the network. Design:
// docs/superpowers/specs/2026-11-29-web-m5-offline-design.md, "Start-up".
//
// main.tsx hydrates the mirror and the outbox from what storage saved before
// anything renders. Saved data from an offline open is trusted only once its
// key check settles (OpenedStorage.keyCheck), so nothing reaches the server
// before that: the first pull waits for check() in createStart, and the
// outbox's and uploader's sends wait for ready().

import type { Outbox } from "../sync/outbox.ts";
import type { StoredMutation } from "../sync/storage.ts";
import type { MirrorStore } from "../sync/store.ts";
import { type Host, type KeyCheck, NetworkError, type OpenedStorage, type Prefs, type Session, SignedOutError } from "./host.ts";
import { INFO_META, type Loader, type SavedSync, watchVisiblePoll } from "./loader.ts";
import { droppedUploadsText, unsavedEditsText } from "./model.ts";
import { DEADLINES_META, lapsedAt, parseDeadlines } from "./offline.ts";
import type { Uploader } from "./uploads.ts";

/**
 * What the key check means for this page. "ok": the saved data is this
 * server's (re-keyed included). "unreachable": no network answer yet.
 * "failed": storage can't be used on this page. "switching": the database was
 * another server's and the page is being replaced.
 */
export type Verdict = "ok" | "unreachable" | "failed" | "switching";

/** Why a start couldn't finish: "network", nothing answered; "server", something did and it wasn't usable. */
export type FailureKind = "network" | "server";

/** The storage check got no usable answer: `kind` says whether the network or the server is why. */
export class UnreachableError extends Error {
  constructor(readonly kind: FailureKind) {
    super(kind === "network" ? "the storage check got no answer" : "the server didn't answer the storage check");
    this.name = "UnreachableError";
  }
}

/** What a start's failure says about the connection: only a request that got no answer is the network's. */
export function failureKind(e: unknown): FailureKind {
  return e instanceof NetworkError || (e instanceof UnreachableError && e.kind === "network") ? "network" : "server";
}

export interface StorageGate {
  /** Rechecks while the check is unsettled, then says what it means. Never rejects. */
  check(): Promise<Verdict>;
  /** Why the last check() said "unreachable". */
  cause(): FailureKind;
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
   * The database was another server's and potem-<new id> replaced it, with
   * `unsent` of the old server's edits (null: not counted). Drop everything
   * shown or queued from the old server, acknowledge, and start again from
   * the new database (leaveOldServer). Called once.
   */
  onServerChanged(unsent: number | null): void;
}

const never = new Promise<never>(() => {});

export function createStorageGate(deps: StorageGateDeps): StorageGate {
  const { opened } = deps;
  if (opened === null) return { check: async () => "ok", cause: () => "network", ready: async () => {} };
  let cause: FailureKind = "network";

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
        deps.onServerChanged(c.unsent);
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
      if (c.status === "unchecked") {
        cause = c.cause ?? "network";
        return "unreachable";
      }
      return verdict;
    },
    cause: () => cause,
    ready: () => verdict.then((v) => (v === "ok" ? undefined : never)),
  };
}

/**
 * The first step of every start. A sign-out the server hasn't heard is sent
 * first: until it is, the session cookie could sign this browser back in, so
 * the page neither reads the session nor opens storage, and shows the
 * signed-out screen whatever the answer ("finished": the server heard it;
 * "pending": no answer). Otherwise it opens storage: null when there is
 * nothing to open (signed out, or offline with no saved key), and the app then
 * shows its sign-in or load-failure screen, as it does without storage.
 */
export async function beginStart(
  host: Pick<Host, "session" | "openStorage">,
): Promise<{ signedOut: "finished" | "pending" } | { opened: OpenedStorage | null }> {
  if (host.session.signOutPending) return { signedOut: (await host.session.finishSignOut()) ? "finished" : "pending" };
  try {
    return { opened: await host.openStorage() };
  } catch (e) {
    console.warn("could not open local storage", e);
    return { opened: null };
  }
}

/**
 * What the loader and the outbox start from. An offline open shows its saved
 * rows before the network answers only while the saved session deadlines
 * (offline.ts) say the session is live; missing or unreadable deadlines say
 * nothing, so they count as passed. Past them, the start asks the network
 * (opened.recheck()) before deciding:
 *
 * - The session answered with a key ("same" or "rekeyed"): not lapsed. The
 *   rows are still left out (`saved` is undefined), so the loader pulls in
 *   full and resets the stored rows.
 * - Any other answer, or none: lapsed. The rows are left out, the outbox is
 *   returned, to be counted and kept for the next sign-in, and the caller ends
 *   the session as "expired", once editing is listening for it.
 *
 * The caller shows a loading state while this runs: the recheck can wait on
 * the network.
 */
export async function readSavedStart(
  opened: Pick<OpenedStorage, "storage" | "saved" | "offline" | "recheck"> | null,
  now: number,
): Promise<{ saved: SavedSync | undefined; outbox: readonly StoredMutation[] | undefined; lapsed: boolean }> {
  if (!opened) return { saved: undefined, outbox: undefined, lapsed: false };
  const { outbox } = opened.saved;
  if (opened.offline) {
    const deadlines = parseDeadlines(await opened.storage.meta(DEADLINES_META).catch(() => null));
    if (deadlines === null || lapsedAt(deadlines, now)) {
      const c = await opened.recheck().catch((): KeyCheck => ({ status: "failed" }));
      return { saved: undefined, outbox, lapsed: c.status !== "same" && c.status !== "rekeyed" };
    }
  }
  // The last /sync/info, so an offline page has the owner's zone and the capabilities.
  const info = await opened.storage.meta(INFO_META).catch(() => null);
  const { cursor, complete, rows } = opened.saved;
  return { saved: { cursor, complete, rows, info }, outbox, lapsed: false };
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
  gate: Pick<StorageGate, "check"> & { cause?: StorageGate["cause"] };
  /** Hears why a start failed, once per failure (the connectivity's reportPull). */
  report?: (kind: FailureKind) => void;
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
      if (verdict === "unreachable") throw new UnreachableError(gate.cause?.() ?? "network");
      await loader.load();
      set({ status: "ready", offline: false });
    } catch (e) {
      if (e instanceof SignedOutError || session.signedOut) return;
      deps.report?.(failureKind(e));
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

/**
 * What to do when the browser reports the network is back, or the window
 * regains focus, after a pull failed. A start that never finished runs again
 * (it shows loading, then ready or the error page). A page whose start
 * finished is live: it only pulls again, so a failure leaves what it shows,
 * and open editors, alone. Never rejects.
 */
export function reconnect(deps: { startUnfinished: boolean; start(): void; reload(): Promise<void>; flush(): Promise<void> }): void {
  if (deps.startUnfinished) deps.start();
  else deps.reload().catch((e: unknown) => console.warn("pull on reconnect failed", e));
  sendWaiting(deps.flush);
}

/**
 * The push socket's hello: the server answers. An unfinished start runs again
 * (its key check opens the outbox after an offline open), and waiting edits
 * go now rather than at the end of the outbox's backoff, which reaches 30 s
 * while offline. The hello pulls on its own.
 */
export function afterHello(deps: { startUnfinished: boolean; start(): void; flush(): Promise<void> }): void {
  if (deps.startUnfinished) deps.start();
  sendWaiting(deps.flush);
}

function sendWaiting(flush: () => Promise<void>): void {
  flush().catch((e: unknown) => console.warn("sending waiting edits failed", e));
}

/**
 * Runs an unfinished start again every 30 s while the page is visible, and at
 * once when it becomes visible after 30 s (watchVisiblePoll), until
 * `unfinished()` is false. A page can show saved data offline while the
 * browser still says it is online, and then no online event comes to retry
 * it. Returns a function that stops it.
 */
export function retryUnfinishedStart(
  start: Pick<Start, "run">,
  doc: EventTarget & { visibilityState: string },
  unfinished: () => boolean,
): () => void {
  // Stopped after the attempt settles, never inside the poll's own call (it
  // re-arms its timer after calling).
  const stop = watchVisiblePoll(
    {
      reload: () =>
        (unfinished() ? start.run() : Promise.resolve()).then(() => {
          if (!unfinished()) stop();
        }),
    },
    doc,
  );
  return stop;
}

/** The prefs key that carries the discarded edits' count across leaveOldServer's reload: a number, or "unknown". */
export const DROPPED_EDITS_PREF = "potem.dropped_edits";

export interface LeaveOldServerDeps {
  outbox: Pick<Outbox, "halt">;
  uploads: Pick<Uploader, "drop">;
  store: Pick<MirrorStore, "clear">;
  opened: Pick<OpenedStorage, "acknowledgeWrongServer">;
  prefs: Prefs | null;
  /** Loads the page again; it then opens the new server's database. */
  reload(): void;
}

/**
 * After a switch to another server's database: drops the old server's edits,
 * uploads and rows from memory, remembers how many edits were discarded for
 * the next page to say, and only then ends storage's refusal of writes and
 * reloads. In that order, nothing queued for the old server can be written to
 * the new database.
 */
export function leaveOldServer(deps: LeaveOldServerDeps, unsent: number | null): void {
  deps.outbox.halt();
  deps.uploads.drop();
  deps.store.clear();
  if (unsent !== 0) {
    try {
      deps.prefs?.setItem(DROPPED_EDITS_PREF, unsent === null ? "unknown" : String(unsent));
    } catch (e) {
      console.warn("could not remember the discarded edits", e);
    }
  }
  deps.opened.acknowledgeWrongServer();
  deps.reload();
}

/** The line about edits a server switch discarded, once: it forgets the count as it reads it. Null when there is none. */
export function takeDroppedEditsText(prefs: Prefs | null): string | null {
  let value: string | null;
  try {
    value = prefs?.getItem(DROPPED_EDITS_PREF) ?? null;
    if (value !== null) prefs?.removeItem(DROPPED_EDITS_PREF);
  } catch {
    return null;
  }
  if (value === null) return null;
  if (value === "unknown") return "Unsent edits from another server were discarded.";
  return /^[1-9][0-9]*$/.test(value) ? unsavedEditsText(Number(value)) : null;
}

/** The prefs key that carries the count of uploads a takeover by another tab dropped (uploads aren't stored). */
export const DROPPED_UPLOADS_PREF = "potem.dropped_uploads";

const countOf = (value: string | null): number => (value !== null && /^[1-9][0-9]*$/.test(value) ? Number(value) : 0);

/**
 * Remembers `n` dropped uploads for the tab that takes over, added to any
 * count no page has shown yet. Nothing for none; never throws.
 */
export function rememberDroppedUploads(prefs: Prefs | null, n: number): void {
  if (n <= 0 || !prefs) return;
  try {
    prefs.setItem(DROPPED_UPLOADS_PREF, String(countOf(prefs.getItem(DROPPED_UPLOADS_PREF)) + n));
  } catch (e) {
    console.warn("could not remember the dropped uploads", e);
  }
}

/** The line about uploads a takeover dropped, once: it forgets the count as it reads it. Null when there is none. */
export function takeDroppedUploadsText(prefs: Prefs | null): string | null {
  let value: string | null;
  try {
    value = prefs?.getItem(DROPPED_UPLOADS_PREF) ?? null;
    if (value !== null) prefs?.removeItem(DROPPED_UPLOADS_PREF);
  } catch {
    return null;
  }
  return droppedUploadsText(countOf(value));
}
