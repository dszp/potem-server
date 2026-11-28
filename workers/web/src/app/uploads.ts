// Uploads files to tasks (SYNC-API §5.6), one at a time per tab.
//
// The uploader knows nothing about the transport: `send` is injected, and the
// page's one (api.ts sendUpload) posts through the BFF. A desktop host can
// pass its own without changing anything here, which is why this file holds
// no URL, header or fetch.
//
// - One upload is in flight at a time; the rest wait in the order added.
// - A retry sends the same sid and the same bytes: the sid is what lets the
//   server answer a repeat with the first result instead of attaching twice.
// - A network failure (send throws), a 502 or 503, or a 409 in_progress is
//   retried after the outbox's backoff (1 s doubling to 30 s), unless the
//   body says retry: false (a 502 graph_403, say), which the server means as
//   final. Any other answer ends the upload as `failed` with the server's
//   error, shown until dismissed.
// - After applied or duplicate the uploader asks for a pull that starts after
//   the answer (loader.pullAfter, as the outbox does) and keeps the upload
//   listed until that pull succeeds, so the file never vanishes from the task
//   between the answer and the pull. A failed pull is retried from 2 s.
// - Files over 25 MiB are refused before sending: To Do's limit, which the
//   BFF and server enforce too.
// - drop() (sign-out) forgets everything and stops the uploader for good;
//   an answer that arrives after it is ignored.

import { pullRetryDelayMs, retryDelayMs } from "../sync/outbox.ts";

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
  newSid(): string;
  /** An upload ended: failed, or applied and pulled (it then leaves pending()). */
  onDone?(u: Upload): void;
}

export interface Uploader {
  /** Queues `file` for `taskId`. Refuses a file over 25 MiB, and everything after drop(). */
  add(taskId: string, file: File): Upload | { refused: "too_large" | "stopped" };
  /** Every upload not yet gone: waiting, sending, applied but not yet pulled, or failed. */
  pending(): readonly Upload[];
  /** How many the server hasn't answered yet: what closing the tab or signing out would lose. */
  unsent(): number;
  /** Forgets a failed or waiting upload. One being sent can't be called back. */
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
}

type Outcome = { ok: true } | { retry: true } | { error: string };

const RETRY_STATUSES = new Set([502, 503]);

async function outcomeOf(res: Response): Promise<Outcome> {
  const body = (await res.json().catch(() => null)) as { status?: unknown; error?: unknown; retry?: unknown } | null;
  if (res.status === 200 && (body?.status === "applied" || body?.status === "duplicate")) return { ok: true };
  const error = typeof body?.error === "string" ? body.error : `http_${res.status}`;
  if (RETRY_STATUSES.has(res.status) && body?.retry !== false) return { retry: true };
  if (res.status === 409 && error === "in_progress") return { retry: true };
  return { error };
}

export function createUploader(deps: UploaderDeps): Uploader {
  let items: readonly Item[] = [];
  let shown: readonly Upload[] = [];
  let running = false;
  let stopped = false;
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

  // Sends one upload until it is answered for good.
  const sendOne = async (item: Item) => {
    update(item, { ...item.upload, state: "sending" });
    const { sid, taskId, name } = item.upload;
    for (let failures = 1; ; failures++) {
      let outcome: Outcome;
      try {
        outcome = await outcomeOf(await deps.send({ taskId, sid, file: item.file, name }));
      } catch {
        outcome = { retry: true };
      }
      if (!live(item)) return;
      if ("ok" in outcome) {
        item.answered = true;
        void settle(item);
        return;
      }
      if ("error" in outcome) {
        update(item, { ...item.upload, state: "failed", error: outcome.error });
        done(item.upload);
        return;
      }
      await deps.sleep(retryDelayMs(failures));
      if (!live(item)) return;
    }
  };

  const run = async () => {
    running = true;
    try {
      for (;;) {
        const next = items.find((i) => i.upload.state === "waiting");
        if (stopped || next === undefined) return;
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
    pending: () => shown,
    unsent: () => items.filter((i) => i.upload.state !== "failed" && !i.answered).length,
    dismiss(sid) {
      const item = items.find((i) => i.upload.sid === sid);
      if (item && item.upload.state !== "sending") remove(item);
    },
    drop() {
      const n = items.filter((i) => i.upload.state !== "failed" && !i.answered).length;
      stopped = true;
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
