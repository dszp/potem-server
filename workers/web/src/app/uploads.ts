// Uploads files to tasks (SYNC-API §5.6), one at a time per tab.
//
// The uploader knows nothing about the transport: `send` is injected, and the
// page passes the host's transport.uploadAttachment, which on the web posts
// through the BFF. A desktop host can pass its own without changing anything
// here, which is why this file holds no URL, header or fetch.
//
// - One upload is in flight at a time; the rest wait in the order added.
// - An upload waits until the server has its task (`ready`): a task whose
//   task.create is still in the outbox would answer 404 unknown_task. Uploads
//   don't go through the outbox, so nothing else orders them after the
//   create. A held upload doesn't block the ones behind it. The page calls
//   recheck() when the store changes and abandon() when the task will never
//   arrive (its create was rejected, or a pull after the create lacks it).
// - A retry sends the same sid and the same bytes: the sid is what lets the
//   server answer a repeat with the first result instead of attaching twice.
// - A network failure (send throws), a 502 or 503, or a 409 in_progress is
//   retried after the outbox's backoff (1 s doubling to 30 s), unless the
//   body says retry: false (a 502 graph_403, say), which the server means as
//   final. Retryable answers are capped as the outbox caps `failed` with
//   retry: the upload gives up on the sixth, or once more than 5 minutes have
//   passed since the first, so one stuck upload can't hold the queue for
//   ever. A thrown send (offline, a timeout) has no cap, as in the outbox.
//   Any other answer ends the upload as `failed` with the server's error,
//   shown until dismissed.
// - Between attempts the upload is `waiting` and can be dismissed, which
//   cancels the retry and lets the next upload go. Only the open request
//   can't be called back.
// - After applied or duplicate the uploader asks for a pull that starts after
//   the answer (loader.pullAfter, as the outbox does) and keeps the upload
//   listed until that pull succeeds, so the file never vanishes from the task
//   between the answer and the pull. A failed pull is retried from 2 s.
// - Files over 25 MiB are refused before sending: To Do's limit, which the
//   BFF and server enforce too. Empty files are refused as well: the server
//   answers an empty body 400 (packages/core/api/uploads.ts).
// - drop() (sign-out) forgets everything, aborts the open request (so a file
//   sign-out counted as lost doesn't attach after all) and stops the
//   uploader for good; an answer that arrives after it is ignored.

import { MAX_FAILED_ANSWERS, MAX_FAILING_MS, pullRetryDelayMs, retryDelayMs } from "../sync/outbox.ts";

/** To Do's per-file limit, 25 MiB (SYNC-API §5.6). */
export const UPLOAD_MAX_BYTES = 25 * 1024 * 1024;

/**
 * The bytes of one upload. A Blob (a File, in the page) for now; a host whose
 * files aren't Blobs would widen this, and the uploader only passes it along.
 */
export type UploadSource = Blob;

export interface UploadRequest {
  taskId: string;
  sid: string;
  file: UploadSource;
  name: string;
  /** Aborted when the uploader is dropped (sign-out); the sender passes it to its request. */
  signal: AbortSignal;
}

export interface Upload {
  sid: string;
  taskId: string;
  name: string;
  size: number;
  state: "waiting" | "sending" | "failed";
  /** For `failed`: the server's error, or http_<status> when it gave none. */
  error?: string;
}

export interface UploaderDeps {
  /** Sends one upload; resolves with the §5.6 answer, throws when none came. */
  send(req: UploadRequest): Promise<Response>;
  /** A pull that starts after this call (loader.pullAfter). */
  pullAfter(): Promise<void>;
  sleep(ms: number): Promise<void>;
  /** Whether the server has the task, so an upload to it can go. */
  ready(taskId: string): boolean;
  /** Milliseconds now, for the 5-minute give-up; defaults to Date.now. */
  now?(): number;
  newSid(): string;
  /** An upload ended: failed, or applied and pulled (it then leaves pending()). */
  onDone?(u: Upload): void;
}

export interface Uploader {
  /** Queues `file` for `taskId`. Refuses a file over 25 MiB, and everything after drop(). */
  add(taskId: string, file: File): Upload | { refused: "too_large" | "empty" | "stopped" };
  /** Every upload not yet gone: waiting, sending, applied but not yet pulled, or failed. */
  pending(): readonly Upload[];
  /** How many the server hasn't answered yet: what closing the tab or signing out would lose. */
  unsent(): number;
  /** Sends the held uploads whose task the server now has. */
  recheck(): void;
  /** Fails the not-yet-sent uploads to a task the server will never have, as unknown_task. */
  abandon(taskId: string): void;
  /** Forgets a failed or waiting upload, cancelling its retry. One whose request is open can't be called back. */
  dismiss(sid: string): void;
  /** Forgets everything and stops; returns how many were unsent. */
  drop(): number;
  subscribe(cb: () => void): () => void;
}

interface Item {
  upload: Upload;
  file: UploadSource;
  // The server answered applied or duplicate; waiting for a pull.
  answered: boolean;
  // Ends the backoff sleep early (dismiss, drop).
  wake?: () => void;
  // sendOne has taken it.
  started?: boolean;
}

// `error` on a retry is what the upload fails with if it gives up.
type Outcome = { ok: true } | { retry: true; error: string } | { error: string };

const RETRY_STATUSES = new Set([502, 503]);

async function outcomeOf(res: Response): Promise<Outcome> {
  const body = (await res.json().catch(() => null)) as { status?: unknown; error?: unknown; retry?: unknown } | null;
  if (res.status === 200 && (body?.status === "applied" || body?.status === "duplicate")) return { ok: true };
  const error = typeof body?.error === "string" ? body.error : `http_${res.status}`;
  if (RETRY_STATUSES.has(res.status) && body?.retry !== false) return { retry: true, error };
  if (res.status === 409 && error === "in_progress") return { retry: true, error };
  return { error };
}

export function createUploader(deps: UploaderDeps): Uploader {
  let items: readonly Item[] = [];
  let shown: readonly Upload[] = [];
  let running = false;
  let stopped = false;
  const aborter = new AbortController();
  const now = deps.now ?? (() => Date.now());
  const watchers = new Set<() => void>();

  const changed = () => {
    shown = items.map((i) => i.upload);
    for (const fn of [...watchers]) {
      try {
        fn();
      } catch {
        /* a listener's own error */
      }
    }
  };
  const live = (item: Item) => !stopped && items.includes(item);
  const update = (item: Item, upload: Upload) => {
    item.upload = upload;
    changed();
  };
  const remove = (item: Item) => {
    items = items.filter((i) => i !== item);
    changed();
  };
  const done = (u: Upload) => {
    try {
      deps.onDone?.(u);
    } catch {
      /* the listener's own error */
    }
  };

  // Pulls until one succeeds, then takes the upload off the list.
  const settle = async (item: Item) => {
    for (let failures = 1; ; failures++) {
      try {
        await deps.pullAfter();
        break;
      } catch {
        if (!live(item)) return;
        await deps.sleep(pullRetryDelayMs(failures));
        if (!live(item)) return;
      }
    }
    if (!live(item)) return;
    remove(item);
    done(item.upload);
  };

  const fail = (item: Item, error: string) => {
    update(item, { ...item.upload, state: "failed", error });
    done(item.upload);
  };

  // Sends one upload until it is answered for good, given up, or dismissed.
  const sendOne = async (item: Item) => {
    const { sid, taskId, name } = item.upload;
    // Retryable answers (not thrown sends): how many, and when the first came.
    let answers = 0;
    let firstAnswer = 0;
    for (let failures = 1; ; failures++) {
      update(item, { ...item.upload, state: "sending" });
      let outcome: Outcome;
      let thrown = false;
      try {
        outcome = await outcomeOf(await deps.send({ taskId, sid, file: item.file, name, signal: aborter.signal }));
      } catch {
        outcome = { retry: true, error: "network" };
        thrown = true;
      }
      if (!live(item)) return;
      if ("ok" in outcome) {
        item.answered = true;
        void settle(item);
        return;
      }
      if (!("retry" in outcome)) return fail(item, outcome.error);
      if (!thrown) {
        if (answers === 0) firstAnswer = now();
        answers += 1;
        if (answers > MAX_FAILED_ANSWERS || now() - firstAnswer > MAX_FAILING_MS) return fail(item, outcome.error);
      }
      update(item, { ...item.upload, state: "waiting" });
      await Promise.race([deps.sleep(retryDelayMs(failures)), new Promise<void>((r) => (item.wake = r))]);
      item.wake = undefined;
      if (!live(item)) return;
    }
  };

  const run = async () => {
    running = true;
    try {
      for (;;) {
        // An item not yet started: one in a backoff is `waiting` too, but its
        // own sendOne is the run's current await, so it is never picked here.
        // An upload whose task the server doesn't have yet is skipped; recheck() runs again.
        const next = items.find((i) => i.upload.state === "waiting" && !i.started && deps.ready(i.upload.taskId));
        if (stopped || next === undefined) return;
        next.started = true;
        await sendOne(next);
      }
    } finally {
      running = false;
    }
  };

  return {
    add(taskId, file) {
      if (stopped) return { refused: "stopped" };
      if (file.size > UPLOAD_MAX_BYTES) return { refused: "too_large" };
      if (file.size === 0) return { refused: "empty" };
      const item: Item = {
        upload: { sid: deps.newSid(), taskId, name: file.name, size: file.size, state: "waiting" },
        file,
        answered: false,
      };
      items = [...items, item];
      changed();
      if (!running) void run();
      return item.upload;
    },
    recheck() {
      if (!running && !stopped) void run();
    },
    abandon(taskId) {
      for (const i of items) {
        if (i.upload.taskId === taskId && !i.started && i.upload.state === "waiting") fail(i, "unknown_task");
      }
    },
    pending: () => shown,
    unsent: () => items.filter((i) => i.upload.state !== "failed" && !i.answered).length,
    dismiss(sid) {
      const item = items.find((i) => i.upload.sid === sid);
      if (!item || item.upload.state === "sending") return;
      remove(item);
      item.wake?.();
    },
    drop() {
      const n = items.filter((i) => i.upload.state !== "failed" && !i.answered).length;
      stopped = true;
      aborter.abort();
      for (const i of items) i.wake?.();
      if (items.length > 0) {
        items = [];
        changed();
      }
      return n;
    },
    subscribe(cb) {
      watchers.add(cb);
      return () => watchers.delete(cb);
    },
  };
}
