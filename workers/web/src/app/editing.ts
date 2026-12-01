// Wires the edit path together, once per page: the outbox posts to the sync
// API's mutations route and the uploader sends through the host's transport,
// the store shows what is pending, an explicit sign-out drops the unsent edits
// and uploads and erases the sync storage, an expired session stops the outbox
// and resets only the stored rows (the stored edits wait for the next
// sign-in), and refused edits become notices for the UI to show.

import type { Mutation, Op, SendResult } from "../sync/mutation.ts";
import { type Cancel, type Outbox, createOutbox } from "../sync/outbox.ts";
import type { StoredMutation, SyncStorage } from "../sync/storage.ts";
import type { PendingContext } from "../sync/overlay.ts";
import type { MirrorStore } from "../sync/store.ts";
import { type Edits, createEdits, defaultListId } from "./edits.ts";
import { type Loader, canArrangeLists, myDayDueToday } from "./loader.ts";
import { type Uploader, createUploader } from "./uploads.ts";
import { type ApiFetch, type Prefs, type Session, type SignOutReason, SignedOutError, type Transport } from "./host.ts";

/** The prefs key for this install's client_id (SYNC-API §5.1). Not sensitive. */
export const CLIENT_ID_KEY = "potem.client_id";

/** POST sync/mutations got an answer other than 2xx. */
export class MutationsHttpError extends Error {
  constructor(readonly status: number) {
    super(`sync/mutations answered ${status}`);
    this.name = "MutationsHttpError";
  }
}

// The BFF refuses these before forwarding (400 bad JSON, 403 a missing
// X-Potem or an Origin other than WEB_ORIGIN, 413 over 256 KiB, 415 wrong
// content type), and the server's 400 is a body it can't parse: the same
// request can never succeed, so the outbox splits the batch instead. A 403
// means the deployment is misconfigured; as permanent it surfaces as a notice
// rather than retrying unseen. A timeout (the web host's 30 s) is not here:
// it throws a TimeoutError and the outbox retries it.
const PERMANENT = new Set([400, 403, 413, 415]);

/** Where sendMutations reports what it sent: the console unless a test passes its own. */
export type SendLog = (message: string, lines: string[]) => void;
const consoleLog: SendLog = (message, lines) => console.info(message, lines);

/**
 * Posts one batch. Resolves with the §5.3 body; throws on any other answer.
 * Logs one line per edit (its id, op and the answer, never its fields), so an
 * edit can be matched with the server's per-mutation log by its id. A request
 * that never answered isn't logged: the outbox sends the same ids again.
 */
export async function sendMutations(
  api: ApiFetch,
  clientId: string,
  batch: readonly Mutation[],
  log: SendLog = consoleLog,
): Promise<SendResult> {
  const res = await api("sync/mutations", { method: "POST", body: JSON.stringify({ client_id: clientId, mutations: batch }) });
  const summary = `Potem sync: sent ${batch.length} ${batch.length === 1 ? "edit" : "edits"}`;
  if (!res.ok) {
    log(summary, batch.map((m) => `${m.id} ${m.op} HTTP ${res.status}`));
    throw new MutationsHttpError(res.status);
  }
  const body = (await res.json()) as SendResult;
  const results = new Map((Array.isArray(body?.results) ? body.results : []).map((r) => [r.id, r]));
  log(
    summary,
    batch.map((m) => {
      const r = results.get(m.id);
      if (!r) return `${m.id} ${m.op} no answer`;
      const error = "error" in r && typeof r.error === "string" ? ` ${r.error}` : "";
      return `${m.id} ${m.op} ${r.status}${error}`;
    }),
  );
  return body;
}

/** An edit the server refused or partly skipped, or that could never be sent. */
export interface Notice {
  id: number;
  op: Op;
  sid: string;
  /**
   * The §5.3 error, the outbox's "refused" / "too_large", the page's
   * "no_default_list", "note_changed" (a note setNotes wouldn't send: the
   * task is gone or its note became HTML), or "superseded" for an applied edit some of whose
   * fields a newer edit had already set.
   */
  error: string;
  /** For "superseded": the fields that weren't kept. */
  fields?: string[];
  /** The edit's mutation id, for an edit the server answered, so it can be found in the server's log. */
  mutationId?: string;
  /** A refused note's text, so the notice can offer to copy it: the edit is gone, the words needn't be. */
  recoverText?: string;
}

export interface Notices {
  list(): readonly Notice[];
  /** Shows a notice for an edit the page itself couldn't make (e.g. no default list to add to). */
  add(n: Omit<Notice, "id">): void;
  subscribe(fn: () => void): () => void;
  dismiss(id: number): void;
}

export interface Editing {
  outbox: Outbox;
  edits: Edits;
  uploads: Uploader;
  /** Edits and uploads the server hasn't answered. */
  unsent(): number;
  /** Unsent edits storage doesn't hold yet (a write running or failed): what closing the tab would lose. */
  unsaved(): number;
  notices: Notices;
  /** Gives the store today's date again; the app calls it when its today changes (midnight, a wake). */
  refreshContext(): void;
  /** The PendingContext the store was last given; the export replays pending edits with the same one. */
  pendingContext(): PendingContext;
  /** How many edits and uploads the end of the session left unsent; null while signed in. */
  discarded(): number | null;
  /** true when the session expired with unsent edits: they stay stored and send after the next sign-in. */
  lapsed(): boolean;
  /** How many unsent edits the expired session kept in storage; 0 otherwise. */
  lapsedEdits(): number;
  /** How many unsent uploads the expired session lost (uploads aren't stored); 0 otherwise. */
  droppedUploads(): number;
  /**
   * Another tab takes over the database: stops the outbox for good without
   * touching storage, so its stored edits are that tab's to send, drops the
   * uploads and stops listening for the session's end, whose erase or reset
   * would hit storage this page no longer has. Returns how many uploads it dropped.
   */
  handOver(): number;
}

export interface EditingDeps {
  api: ApiFetch;
  store: MirrorStore;
  loader: Pick<Loader, "pullAfter" | "today" | "info" | "onPulled">;
  /** A session that has already ended (its answer came before editing existed) is handled as soon as editing is created. */
  session: Pick<Session, "onSignedOut" | "signOutReason">;
  /** The host's prefs, or null when it has none. */
  prefs: Prefs | null;
  /** Where the outbox writes each mutation's state; erased on an explicit sign-out, its rows reset when the session expires. */
  syncStorage: SyncStorage;
  random?: () => string;
  now?: () => Date;
  schedule?: (fn: () => void, ms: number) => Cancel;
  /** Sends one upload: the host's transport.uploadAttachment. */
  upload: Transport["uploadAttachment"];
  /** The outbox saved by an earlier page, in order: unsent edits queue with their ids, applied ones wait for a pull. */
  initial?: readonly StoredMutation[];
  /**
   * Resolves once edits and uploads may go to the server: the page's check
   * that the saved data belongs to the server the session reaches. Edits are
   * stored while it waits. Omitted, they go at once.
   */
  ready?: () => Promise<void>;
}

// The stored id, or a new one saved for next time. Storage can throw (blocked
// site data, a full quota); the page then uses an id of its own.
function clientId(storage: Prefs | null, random: () => string): string {
  try {
    const kept = storage?.getItem(CLIENT_ID_KEY);
    if (kept && kept.startsWith("web-")) return kept;
  } catch {
    /* unreadable: make one */
  }
  const id = `web-${random()}`;
  try {
    storage?.setItem(CLIENT_ID_KEY, id);
  } catch {
    /* unwritable: this page keeps it */
  }
  return id;
}

function createNotices(): Notices {
  let items: readonly Notice[] = [];
  let next = 1;
  const watchers = new Set<() => void>();
  const notify = () => {
    for (const fn of [...watchers]) fn();
  };
  return {
    list: () => items,
    subscribe(fn) {
      watchers.add(fn);
      return () => watchers.delete(fn);
    },
    add(n) {
      items = [...items, { id: next++, ...n }];
      notify();
    },
    dismiss(id) {
      const kept = items.filter((n) => n.id !== id);
      if (kept.length === items.length) return;
      items = kept;
      notify();
    },
  };
}

/**
 * Sends waiting edits as soon as the browser is back online, rather than at
 * the end of a backoff. Returns a function that stops watching.
 */
export function watchOnline(outbox: Pick<Outbox, "flush">, target: EventTarget): () => void {
  const onOnline = () => void outbox.flush();
  target.addEventListener("online", onOnline);
  return () => target.removeEventListener("online", onOnline);
}

/** What leaving the page would lose, for the beforeunload warning. */
export interface LeaveState {
  /** An edit box holds a change it hasn't saved (unloading doesn't unmount it, so it can't save). */
  editorDirty: boolean;
  /** Uploads the server hasn't answered: they live in memory only. */
  unsentUploads: number;
  unsentEdits: number;
  /** Unsent edits storage doesn't hold: the write is still running, or it failed. */
  unsavedEdits: number;
  /** false when the page runs on memory storage, which a reload loses. */
  storageKeepsEdits: boolean;
  /** The page is reloading itself (a server switch): nothing to ask. */
  leavingOnPurpose: boolean;
}

/** Whether closing or reloading the tab should ask first. */
export function warnOnLeave(s: LeaveState): boolean {
  if (s.leavingOnPurpose) return false;
  return s.editorDirty || s.unsentUploads > 0 || (s.storageKeepsEdits ? s.unsavedEdits : s.unsentEdits) > 0;
}

/**
 * Whether a reload the person asked for (Reload on a new version) may skip the
 * leave prompt: only when leaving wouldn't warn about something this page
 * can't keep. Otherwise the browser asks, as it would for any reload.
 */
export function mayReloadSilently(s: LeaveState): boolean {
  return !warnOnLeave({ ...s, leavingOnPurpose: false });
}

/** How long an explicit sign-out waits for unsent edits to go before it signs out anyway. */
export const SIGN_OUT_FLUSH_MS = 3_000;

/**
 * Sends what is unsent, giving up after `ms`: sign-out calls it first, so an
 * edit made just before pressing Sign out isn't lost to the discard. With
 * nothing unsent it resolves at once: flush() would otherwise wait on a pull
 * retry, which sign-out doesn't need. Never rejects.
 */
export function flushWithin(
  outbox: Pick<Outbox, "flush" | "unsent">,
  ms: number = SIGN_OUT_FLUSH_MS,
  schedule: (fn: () => void, ms: number) => Cancel = platformSchedule,
): Promise<void> {
  if (outbox.unsent().length === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const cancel = schedule(resolve, ms);
    outbox.flush().then(
      () => {
        cancel();
        resolve();
      },
      () => {
        cancel();
        resolve();
      },
    );
  });
}

const platformSchedule = (fn: () => void, ms: number): Cancel => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

export function createEditing(deps: EditingDeps): Editing {
  const { api, store, loader, session } = deps;
  const random = deps.random ?? (() => crypto.randomUUID());
  const id = clientId(deps.prefs, random);

  const schedule = deps.schedule ?? platformSchedule;
  // How many edits and uploads the end of the session left unsent; null while signed in.
  let discarded: number | null = null;
  let lapsedEdits = 0;
  let droppedUploads = 0;
  // Set only by an explicit sign-out, which erases the storage: from then on
  // it refuses every write. After an expiry nothing is erased, so a failed
  // put is a real failure (an unsent edit's only copy).
  let erased = false;
  const outbox = createOutbox({
    send: (batch) => sendMutations(api, id, batch),
    // Not reload(): a pull already in flight may predate the server's write.
    // This pull started after every applied create's answer, so a task it
    // lacks is one the server doesn't have.
    pull: () => loader.pullAfter().then(() => abandonLostUploads(outbox.unsent())),
    now: deps.now ?? (() => new Date()),
    random,
    schedule,
    isSignedOut: (err) => err instanceof SignedOutError,
    isPermanent: (err) => err instanceof MutationsHttpError && PERMANENT.has(err.status),
    storage: deps.syncStorage,
    // After sign-out the storage is erased and refuses every write (the drops
    // discard() queues, a put still in flight); that refusal is expected.
    onStorageError: (e) => {
      if (!erased) console.warn("outbox storage write failed", e);
    },
    initial: deps.initial,
    ready: deps.ready,
  });

  // The store's PendingContext. The default list is kept through a resync's
  // clear(), which empties the lists for a moment.
  let today: string | null = null;
  let defaultList = "";
  const push = () => store.setPending(outbox.pending(), { today: (today = loader.today()), defaultListId: defaultList });
  const refreshContext = () => {
    const nextDefault = defaultListId(store) ?? defaultList;
    if (loader.today() === today && nextDefault === defaultList) return;
    defaultList = nextDefault;
    push();
  };
  defaultList = defaultListId(store) ?? "";
  push();
  outbox.subscribe(push);
  store.subscribe("lists", refreshContext);

  // A failed upload is shown beside the task's files (TaskDetail), not as a
  // notice, so the uploader needs no onDone here. An upload waits until the
  // base (the server's state) has its task, and is rechecked whenever the
  // store's tasks change: the pull that brings a new task notifies "tasks".
  const ready = deps.ready;
  const uploads = createUploader({
    // Waits as the outbox does: a file for a saved task must not reach another server.
    send: ready ? (req) => ready().then(() => deps.upload(req)) : deps.upload,
    pullAfter: () => loader.pullAfter(),
    sleep: (ms) => new Promise<void>((resolve) => void schedule(resolve, ms)),
    ready: (taskId) => store.baseTask(taskId) !== undefined,
    newSid: random,
  });
  store.subscribe("tasks", () => uploads.recheck());

  // Fails the held uploads whose task the base lacks after a successful pull,
  // unless a task.create for it is still in `creating`: the create was
  // rejected, or applied and the task deleted since. Only after a successful
  // pull: during one, a 410 resync empties the base for a moment.
  function abandonLostUploads(creating: readonly Mutation[]): void {
    const sids = new Set(creating.filter((m) => m.op === "task.create").map((m) => m.sid));
    for (const u of uploads.pending()) {
      if (u.state === "waiting" && !sids.has(u.taskId) && store.baseTask(u.taskId) === undefined) uploads.abandon(u.taskId);
    }
  }
  // After every pull, whoever started it (push, poll, focus), so a task deleted
  // elsewhere while nothing is edited here fails its held uploads too. Such a
  // pull may have started before a create's answer, so an applied create whose
  // own pull hasn't landed (still in pending()) keeps its uploads waiting;
  // the outbox's pull above settles those.
  loader.onPulled(() => abandonLostUploads(outbox.pending()));

  // Registered before the app renders, so the count is set before the
  // signed-out screen reads it. endSession has already cleared and sealed the
  // store, and seal() drops the overlay, so discarding after it shows nothing
  // different on screen. Dropping the uploads also stops an upload whose send
  // throws SignedOutError from being retried.
  // An explicit sign-out discards the edits and erases the sync storage after
  // the count: the next account must not inherit this one's rows or outbox.
  // An expired session is the same account's to resume: the outbox stops
  // without a storage write, so its stored edits wait for the next sign-in,
  // and only the rows are reset, so a reload before then can't show them.
  const onEnded = (reason: SignOutReason) => {
    if (reason === "signed_out") {
      discarded = outbox.discard() + uploads.drop();
      erased = true;
      deps.syncStorage.erase().catch((e: unknown) => console.warn("sync storage erase failed", e));
      return;
    }
    lapsedEdits = outbox.halt();
    droppedUploads = uploads.drop();
    discarded = lapsedEdits + droppedUploads;
    // Safe against a put still in flight landing after it: reset deletes only
    // rows, never mutations (storage.ts Commit), so the stored edits survive.
    // complete: false, because a kept cursor over no rows would make the next
    // start pull incrementally into an empty mirror; it does a full sync instead.
    deps.syncStorage.commit({ reset: true, rows: [], complete: false }).catch((e: unknown) => console.warn("sync storage reset failed", e));
  };
  const stopListening = session.onSignedOut(onEnded);
  // An end that came before this listener (a signed-out answer while storage
  // opened) has already run the other listeners: run this one now.
  if (session.signOutReason !== null) onEnded(session.signOutReason);
  // After sign-out an edit has nowhere to go (the store is sealed and the
  // outbox stopped); queuing it would only miscount what was lost.
  const guarded = { enqueue: (m: Parameters<Outbox["enqueue"]>[0]) => (discarded === null ? outbox.enqueue(m) : null) };

  const notices = createNotices();
  // An empty note (one the edit cleared) has nothing to copy, and the notice
  // would otherwise stay until dismissed.
  const recover = (text: unknown) => (typeof text === "string" && text !== "" ? { recoverText: text } : {});
  outbox.onRejected((m, r) => {
    // The task will never reach the server, so neither will its uploads.
    if (m.op === "task.create") uploads.abandon(m.sid);
    const body = m.op === "task.update" ? (m.fields?.["body"] as { content?: unknown } | null | undefined) : undefined;
    notices.add({ op: m.op, sid: m.sid, error: r.error, mutationId: m.id, ...recover(body?.content) });
  });
  outbox.onSuperseded((m, fields) => notices.add({ op: m.op, sid: m.sid, error: "superseded", fields, mutationId: m.id }));

  return {
    outbox,
    uploads,
    unsent: () => outbox.unsent().length + uploads.unsent(),
    unsaved: () => outbox.unsaved(),
    edits: createEdits(guarded, store, loader, {
      newSid: random,
      onNoteRefused: (sid, text) => notices.add({ op: "task.update", sid, error: "note_changed", ...recover(text) }),
      canArrangeLists: () => canArrangeLists(loader.info()),
      myDayDueToday: () => myDayDueToday(loader.info()),
    }),
    notices,
    refreshContext,
    pendingContext: () => ({ today: today ?? loader.today(), defaultListId: defaultList }),
    discarded: () => discarded,
    lapsed: () => lapsedEdits > 0,
    lapsedEdits: () => lapsedEdits,
    droppedUploads: () => droppedUploads,
    handOver() {
      stopListening();
      outbox.halt();
      return uploads.drop();
    },
  };
}
