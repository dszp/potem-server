// Loads the mirror: GET /sync/info for the owner's zone and the server's
// capabilities, then the change feed (docs/SYNC-API.md sections 4.1 and 14.1)
// through the engine's pullAll. The cursor is kept for incremental pulls.

import { type FetchPage, pullAll } from "../sync/pull.ts";
import type { SyncStorage } from "../sync/storage.ts";
import type { FeedChange, FeedPage } from "../sync/feed.ts";
import type { AdapterSummary, MirrorStore } from "../sync/store.ts";
import type { PullResult } from "./offline.ts";
import { isServerId } from "./server-id.ts";
import { throttle } from "./throttle.ts";
import { type ApiFetch, NetworkError, type Session, SignedOutError, noAnswer } from "./host.ts";

/** The server answered with an error status. A request that got no answer at all is a different failure (fetch rejects). */
export class HttpAnswerError extends Error {
  constructor(
    what: string,
    readonly status: number,
  ) {
    super(`${what} answered ${status}`);
  }
}

/** Whether `e` means the request never got an answer: only the tag the fetch boundary puts on it (host.ts NetworkError). */
function neverAnswered(e: unknown): boolean {
  return e instanceof NetworkError;
}

/** `api(path)`, with a rejection that isn't the sign-out read as no answer (ApiFetch's contract says as much; a stub may not). */
async function ask(api: ApiFetch, path: string): Promise<Response> {
  try {
    return await api(path);
  } catch (e) {
    throw noAnswer(e);
  }
}

/** The body as JSON. A body that doesn't parse is the server's fault; one that never arrives is no answer. */
async function readBody(res: Response): Promise<unknown> {
  try {
    return await res.json();
  } catch (e) {
    throw e instanceof SyntaxError ? e : noAnswer(e);
  }
}

/**
 * The feed request (SYNC-API 4.5). The page keeps the active scope (open tasks
 * and recent completions); the export pulls all. 1000 is the feed's largest page.
 */
const changesPath = (scope: "active" | "all") => `sync/changes?scope=${scope}&limit=1000`;
const FOCUS_INTERVAL_MS = 30_000;

export interface ServerInfo {
  /** The server's id (`server_id`): names the web app's database, so it is checked with isServerId. */
  serverId: string;
  /** The IANA zone the feed's bare dates are in and "today" is computed in. */
  timezone: string;
  capabilities: Record<string, unknown>;
  /** /sync/info's `adapters` (SYNC-API 5.8); empty when the server sends none. */
  adapters: readonly AdapterSummary[];
}

/** The adapters in /sync/info's answer that carry a string id and name; synced_fields keeps only strings, and problem is a non-empty string or null. Anything else is dropped. */
export function adaptersOf(v: unknown): AdapterSummary[] {
  if (!Array.isArray(v)) return [];
  const out: AdapterSummary[] = [];
  for (const a of v as unknown[]) {
    if (typeof a !== "object" || a === null) continue;
    const { id, name, state, synced_fields, problem } = a as Record<string, unknown>;
    if (typeof id !== "string" || typeof name !== "string") continue;
    out.push({
      id,
      name,
      state: typeof state === "string" ? state : "off",
      synced_fields: Array.isArray(synced_fields) ? synced_fields.filter((f): f is string => typeof f === "string") : [],
      problem: typeof problem === "string" && problem !== "" ? problem : null,
    });
  }
  return out;
}

/** What storage saved for the loader: StoredAccount's rows, cursor and complete flag, and the server info. */
export interface SavedSync {
  cursor: string | null;
  /** false while a full sync was still paging: its cursor can't resume it, and its rows aren't the whole mirror. */
  complete: boolean;
  rows: readonly FeedChange[];
  /** The last /sync/info read, as saved under meta INFO_META; null when there is none. */
  info: string | null;
}

/** The storage meta name the last /sync/info read is saved under. */
export const INFO_META = "info";
/** My Day suggestions: the day Yesterday last came from (suggestions.ts), kept per account like the rest of meta. */
export const CATCH_UP_META = "suggest_catch_up_day";
const BARE_DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface Loader {
  /**
   * /sync/info, then a pull: from the saved cursor the first time, when the
   * saved sync was complete, else in full. Throws when either fails; a failed
   * load keeps the saved cursor for the next one.
   */
  load(): Promise<void>;
  /**
   * Whether the mirror holds saved rows from a complete sync, so the page can
   * show them before the network answers. A saved sync that hadn't finished
   * isn't applied: it would show part of the mirror as all of it.
   */
  hydrated(): boolean;
  /** The saved rows are gone from storage (a re-key dropped them): empties the mirror, and the next load pulls in full. */
  discardSaved(): void;
  /** An incremental pull from the kept cursor; nothing before the first load. Concurrent calls share one pull. */
  reload(): Promise<void>;
  /**
   * An incremental pull that starts after this call: it waits out a pull
   * already in flight (whether it succeeds or not), then pulls again. The
   * outbox uses it once the server has answered a batch, since a pull that
   * began before the answer may predate the server's write. Before the first
   * load has pulled, it waits for a load in flight and then pulls, or, with
   * none, rejects: a page showing saved data can send edits before it loads.
   */
  pullAfter(): Promise<void>;
  /** Runs `fn` after each pull that succeeds: load, reload or pullAfter, whoever started it. Returns a function that stops it. */
  onPulled(fn: () => void): () => void;
  /** Re-reads /sync/info: replaces the info, the store's adapters and the saved copy. No feed pull. Throws when the read fails. */
  refreshInfo(): Promise<void>;
  /** What /sync/info said: the saved read until a load reads it live. */
  info(): ServerInfo | null;
  /** Today in the server's zone, as YYYY-MM-DD. */
  today(now?: Date): string;
  /** The day My Day's Yesterday suggestions last came from (meta CATCH_UP_META); null when none or unreadable. */
  catchUpDay(): Promise<string | null>;
  /** Remembers that day when it is later than the stored one, so the section only moves forward. */
  rememberCatchUpDay(day: string): Promise<void>;
}

/** Whether My Day can be edited: on unless /sync/info says capabilities.my_day is false. */
export function myDayOn(info: ServerInfo | null): boolean {
  return info?.capabilities["my_day"] !== false;
}

/** Whether the server takes due-today tasks in My Day: capabilities.my_day_due_today is true (SYNC-API 5.2). */
export function myDayDueToday(info: ServerInfo | null): boolean {
  return info?.capabilities["my_day_due_today"] === true;
}

/** Whether lists can be moved and grouped: capabilities.list_appearance_write is true (SYNC-API 5.2). */
export function canArrangeLists(info: ServerInfo | null): boolean {
  return info?.capabilities["list_appearance_write"] === true;
}

/** Whether files can be uploaded: capabilities.attachment_upload is true (SYNC-API 5.6). */
export function canUploadAttachments(info: ServerInfo | null): boolean {
  return info?.capabilities["attachment_upload"] === true;
}

/** Whether the server has adapters to set up: capabilities.adapters is true (SYNC-API 5.8). */
export function adaptersOn(info: ServerInfo | null): boolean {
  return info?.capabilities["adapters"] === true;
}

/** Whether steps can be reordered: on unless capabilities.step_order is false. */
export function canReorderSteps(info: ServerInfo | null): boolean {
  return info?.capabilities["step_order"] !== false;
}

/** The date `now` falls on in `timeZone`, as YYYY-MM-DD. */
export function todayIn(timeZone: string, now: Date): string {
  // en-CA formats a date as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** The FetchPage pullAll uses: the feed in `scope` (active unless said), mapping a cursor 410 to its 410 result. */
export function changesFetchPage(api: ApiFetch, session: Pick<Session, "signedOut">, scope: "active" | "all" = "active"): FetchPage {
  const path = changesPath(scope);
  return async (cursor) => {
    const res = await ask(api, cursor === null ? path : `${path}&${new URLSearchParams({ cursor })}`);
    if (res.ok) {
      const page = (await readBody(res)) as FeedPage;
      // The transport checked when the headers arrived; the session can end while
      // the body is read. The sealed store would drop the page anyway; this
      // stops the pull too.
      if (session.signedOut) throw new SignedOutError();
      return { ok: true, page };
    }
    const body = (await readBody(res).catch(() => null)) as { error?: unknown } | null;
    if (res.status === 410 && (body?.error === "cursor_reset" || body?.error === "cursor_expired")) {
      return { ok: false, status: 410, error: body.error };
    }
    throw new HttpAnswerError("the change feed", res.status);
  };
}

/** /sync/info's server_id when it is a valid id (isServerId), else null. */
export function serverIdOf(body: unknown): string | null {
  const id = typeof body === "object" && body !== null ? (body as { server_id?: unknown }).server_id : undefined;
  return isServerId(id) ? id : null;
}

const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

function isZone(timeZone: string): boolean {
  if (timeZone === "") return false;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** The saved info when it is a valid ServerInfo, else null. */
export function parseSavedInfo(text: string | null): ServerInfo | null {
  if (text === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const { serverId, timezone, capabilities, adapters } = v as Record<string, unknown>;
  if (!isServerId(serverId) || typeof timezone !== "string" || !isZone(timezone)) return null;
  if (typeof capabilities !== "object" || capabilities === null || Array.isArray(capabilities)) return null;
  return { serverId, timezone, capabilities: capabilities as Record<string, unknown>, adapters: adaptersOf(adapters) };
}

/**
 * `saved` is what storage held at start: a complete sync's rows are applied
 * to `store` here, and its info stands in for /sync/info until a load.
 * `report` hears what each read of the server did: "ok" after a pull,
 * "network" or "server" after a failed /sync/info or pull (neverAnswered),
 * nothing for one the sign-out ended.
 */
export function createLoader(
  api: ApiFetch,
  store: MirrorStore,
  session: Pick<Session, "signedOut">,
  storage: SyncStorage,
  saved?: SavedSync,
  report?: (result: PullResult) => void,
): Loader {
  const fetchPage = changesFetchPage(api, session);
  let info: ServerInfo | null = parseSavedInfo(saved?.info ?? null);
  let cursor: string | null = null;
  // The cursor the first load resumes from; null once used or discarded.
  let resume = saved?.complete ? saved.cursor : null;
  store.setAdapters(info?.adapters ?? []);
  let hydrated = saved?.complete === true && saved.rows.length > 0 && store.applyPage(saved.rows);
  let reloading: Promise<void> | null = null;
  // The load in flight, until it ends.
  let loading: Promise<void> | null = null;
  let warnedZone = false;
  const pulledHooks = new Set<() => void>();
  const pulled = () => {
    for (const fn of [...pulledHooks]) {
      try {
        fn();
      } catch (e) {
        console.warn("onPulled listener failed", e);
      }
    }
  };

  async function readInfo(): Promise<ServerInfo> {
    const res = await ask(api, "sync/info");
    if (!res.ok) throw new HttpAnswerError("/sync/info", res.status);
    const body = (await readBody(res)) as { server_id?: unknown; timezone?: unknown; capabilities?: unknown; adapters?: unknown };
    const serverId = serverIdOf(body);
    if (serverId === null) throw new Error("/sync/info has no valid server_id");
    let timezone = typeof body.timezone === "string" && isZone(body.timezone) ? body.timezone : null;
    if (timezone === null) {
      // A server from before 0.19.1 doesn't send its zone; a zone Intl doesn't
      // know would throw on every "today".
      timezone = browserZone();
      if (!warnedZone) console.warn(`/sync/info has no usable timezone; using the browser's (${timezone})`);
      warnedZone = true;
    }
    const capabilities = typeof body.capabilities === "object" && body.capabilities !== null ? body.capabilities : {};
    return { serverId, timezone, capabilities: capabilities as Record<string, unknown>, adapters: adaptersOf(body.adapters) };
  }

  // A pull that fails once the session has ended failed because of it: sign-out
  // erases the storage, and every later commit rejects. Its callers ignore a
  // SignedOutError, so the pull ends quietly instead of logging that error.
  const pull = (from: string | null) =>
    pullAll(fetchPage, store, storage, from).then(
      (r) => {
        report?.("ok");
        return r;
      },
      (e: unknown) => {
        if (session.signedOut) throw new SignedOutError();
        if (!(e instanceof SignedOutError)) report?.(neverAnswered(e) ? "network" : "server");
        throw e;
      },
    );

  function reload(): Promise<void> {
    if (cursor === null) return Promise.resolve();
    reloading ??= pull(cursor)
      .then((r) => {
        cursor = r.cursor;
        pulled();
      })
      .finally(() => {
        reloading = null;
      });
    return reloading;
  }

  async function refreshInfo(): Promise<void> {
    info = await readInfo();
    store.setAdapters(info.adapters);
    await storage.setMeta(INFO_META, JSON.stringify(info)).catch((e: unknown) => {
      if (!session.signedOut) console.warn("could not save the server info", e);
    });
  }

  async function catchUpDay(): Promise<string | null> {
    const v = await storage.meta(CATCH_UP_META).catch(() => null);
    return v !== null && BARE_DAY.test(v) ? v : null;
  }

  return {
    refreshInfo,
    catchUpDay,
    async rememberCatchUpDay(day) {
      if (!BARE_DAY.test(day)) return;
      const stored = await catchUpDay();
      if (stored !== null && stored >= day) return;
      await storage.setMeta(CATCH_UP_META, day).catch((e: unknown) => {
        if (!session.signedOut) console.warn("could not save the suggestions day", e);
      });
    },
    load() {
      const run = (async () => {
        info = await readInfo().catch((e: unknown) => {
          if (!session.signedOut && !(e instanceof SignedOutError)) report?.(neverAnswered(e) ? "network" : "server");
          throw e;
        });
        store.setAdapters(info.adapters);
        // Kept for an offline start's zone and capabilities; a failure only costs that.
        storage.setMeta(INFO_META, JSON.stringify(info)).catch((e: unknown) => {
          if (!session.signedOut) console.warn("could not save the server info", e);
        });
        cursor = (await pull(resume)).cursor;
        resume = null;
        pulled();
      })();
      const tracked: Promise<void> = run.finally(() => {
        if (loading === tracked) loading = null;
      });
      // Awaited only by pullAfter, which reports the failure itself.
      tracked.catch(() => undefined);
      loading = tracked;
      return run;
    },

    hydrated: () => hydrated,

    discardSaved() {
      resume = null;
      hydrated = false;
      store.clear();
    },

    reload,

    pullAfter() {
      if (cursor === null) {
        // No pull has brought the server's state yet: wait for the first one.
        if (loading === null) return Promise.reject(new Error("pullAfter: nothing has loaded yet"));
        return loading.then(() => (cursor === null ? Promise.reject(new Error("pullAfter: the load didn't pull")) : reload()));
      }
      const prior = reloading;
      if (prior === null) return reload();
      // `reloading` is cleared before `prior` settles, so this starts a new
      // pull, or joins one another caller started after `prior` ended.
      return prior.then(reload, reload);
    },

    onPulled(fn) {
      pulledHooks.add(fn);
      return () => void pulledHooks.delete(fn);
    },

    info: () => info,

    today: (now = new Date()) => todayIn(info?.timezone ?? browserZone(), now),
  };
}

/**
 * Pulls new changes when the window gains focus, at most once every 30 s; the
 * load counts as the first. A failure is logged and the mirror kept. Returns a
 * function that stops watching.
 */
export function watchFocus(loader: Pick<Loader, "reload">, target: EventTarget): () => void {
  const onFocus = throttle(() => {
    loader.reload().catch((e: unknown) => console.warn("pull on focus failed", e));
  }, FOCUS_INTERVAL_MS);
  target.addEventListener("focus", onFocus);
  return () => target.removeEventListener("focus", onFocus);
}

/** How often a visible page pulls on its own while the push socket isn't open (live.ts). */
const POLL_INTERVAL_MS = 30_000;

/**
 * Pulls every 30 s while the page is visible, so a change made elsewhere (the
 * Mac or iPhone app) shows up without a focus change or an edit here. A
 * hidden page doesn't pull; when it's shown again it pulls at once if 30 s or
 * more have passed since the last pull, otherwise when the 30 s are up. The
 * page has just pulled when this starts, so the first pull is 30 s later.
 * An idle incremental pull is one small request, cheap at any mirror size.
 * watchLive (live.ts) starts it while the push socket isn't open and stops it
 * while it is.
 */
export function watchVisiblePoll(
  loader: Pick<Loader, "reload">,
  doc: EventTarget & { visibilityState: string },
): () => void {
  let last = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const pull = () => {
    last = Date.now();
    loader.reload().catch((e: unknown) => console.warn("periodic pull failed", e));
    timer = setTimeout(pull, POLL_INTERVAL_MS);
  };
  const schedule = () => {
    clearTimeout(timer);
    timer = undefined;
    if (doc.visibilityState !== "visible") return;
    const wait = last + POLL_INTERVAL_MS - Date.now();
    if (wait <= 0) pull();
    else timer = setTimeout(pull, wait);
  };

  doc.addEventListener("visibilitychange", schedule);
  schedule();
  return () => {
    doc.removeEventListener("visibilitychange", schedule);
    clearTimeout(timer);
  };
}
