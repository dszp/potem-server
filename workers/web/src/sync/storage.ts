import type { FeedChange } from "./feed";
import type { Mutation } from "./mutation";

// Where the engine's durable state lives. The engine keeps its working copy in
// memory (MirrorStore, the outbox); a SyncStorage is what survives a reload.
// Implementations: memoryStorage here, IndexedDB for the web app and SQLite for
// the desktop host later. All of them run storage.contract.ts.

export interface StoredMutation {
  mutation: Mutation;
  state: "unsent" | "applied";
}

export interface StoredAccount {
  cursor: string | null;
  /** false while a full sync is still paging. */
  complete: boolean;
  /** One current row per (kind, id), as the feed last sent it; no deletion records. */
  rows: readonly FeedChange[];
  /** In the order first put. */
  outbox: readonly StoredMutation[];
}

export interface Commit {
  /** Delete every row (not the mutations) before applying `rows`. */
  reset?: true;
  rows?: readonly FeedChange[];
  cursor?: string;
  complete?: boolean;
  /** Upserts by mutation id; a put of an existing id keeps its place. */
  putMutations?: readonly StoredMutation[];
  /** Applied after `putMutations`, so an id both put and dropped in one commit is gone. */
  dropMutations?: readonly string[];
}

export interface SyncStorage {
  load(): Promise<StoredAccount>;
  /** All of it or none of it. */
  commit(c: Commit): Promise<void>;
  /**
   * Deletes rows, cursor, mutations and meta (sign-out). Final: every later
   * commit or setMeta on this instance rejects and stores nothing, so a write
   * still in flight at sign-out can't put the account's data back. It is also
   * ordered after every write already issued: an implementation queues it
   * behind open transactions or aborts them, so nothing an earlier commit
   * wrote survives it.
   */
  erase(): Promise<void>;
  /** Small per-account values (client_id, server_id); null when unset. */
  meta(key: string): Promise<string | null>;
  setMeta(key: string, value: string): Promise<void>;
}

// Feed rows and mutations are JSON, so a JSON round trip copies them without
// structuredClone (not in the engine's ES2022 lib). Every implementation hands
// out and keeps its own copies, as a database would.
const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const rowKey = (r: FeedChange) => `${r.kind}:${r.id}`;

export function memoryStorage(): SyncStorage {
  let rows = new Map<string, FeedChange>();
  let outbox = new Map<string, StoredMutation>();
  let cursor: string | null = null;
  let complete = false;
  const meta = new Map<string, string>();
  let erased = false;
  const refuseAfterErase = () => {
    if (erased) throw new Error("storage: erased");
  };

  return {
    async load() {
      return {
        cursor,
        complete,
        rows: [...rows.values()].map(copy),
        outbox: [...outbox.values()].map(copy),
      };
    },

    async commit(c) {
      refuseAfterErase();
      // Stage on copies and validate everything; assign only if all of it held.
      const nextRows = c.reset ? new Map<string, FeedChange>() : new Map(rows);
      for (const r of c.rows ?? []) {
        if (typeof r?.id !== "string" || typeof r.kind !== "string") {
          throw new TypeError("storage: a row needs a string kind and id");
        }
        if (r.deleted) nextRows.delete(rowKey(r));
        else nextRows.set(rowKey(r), copy(r));
      }
      const nextOutbox = new Map(outbox);
      for (const m of c.putMutations ?? []) {
        if (typeof m?.mutation?.id !== "string") throw new TypeError("storage: a mutation needs a string id");
        nextOutbox.set(m.mutation.id, copy(m)); // Map.set on an existing key keeps its position
      }
      for (const id of c.dropMutations ?? []) nextOutbox.delete(id);

      rows = nextRows;
      outbox = nextOutbox;
      if (c.cursor !== undefined) cursor = c.cursor;
      if (c.complete !== undefined) complete = c.complete;
    },

    async erase() {
      erased = true;
      rows = new Map();
      outbox = new Map();
      cursor = null;
      complete = false;
      meta.clear();
    },

    async meta(key) {
      return meta.get(key) ?? null;
    },

    async setMeta(key, value) {
      refuseAfterErase();
      meta.set(key, value);
    },
  };
}
