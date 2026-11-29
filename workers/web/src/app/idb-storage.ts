import type { FeedChange } from "../sync/feed.ts";
import type { Commit, StoredAccount, StoredMutation, SyncStorage } from "../sync/storage.ts";
import { type DataKey, type Sealed, seal, unseal } from "./crypt.ts";

// The web app's SyncStorage: one IndexedDB database per server, every value
// AES-GCM sealed under the account's key (crypt.ts). Only IndexedDB keys are in
// the clear: "<kind>:<id>" for rows, the mutation id for the outbox, the meta
// name, and the outbox's `seq`. Design: docs/superpowers/specs/2026-11-29-web-m5-offline-design.md,
// "The database" and "The key".
//
// WebCrypto is async and an IndexedDB transaction can't wait on it (it commits
// once no request is pending), so every write seals all its values first and
// then opens one transaction. A failure before the transaction writes nothing;
// a failure inside it aborts it.

export interface AccountDbEnv {
  idb: IDBFactory;
  subtle: SubtleCrypto;
  random: (n: number) => Uint8Array;
}

export interface AccountDb {
  /** The stored key and its fingerprint, or null. */
  storedKey(): Promise<DataKey | null>;
  /** Stores `k` as the account's key; rejects when a key is already stored (rekey replaces one). */
  setKey(k: DataKey): Promise<void>;
  /** A SyncStorage over this database under `key`. */
  storage(key: CryptoKey): SyncStorage;
  /**
   * Decrypts the outbox and meta under `from`, re-encrypts under `to.key`, drops
   * the rows (and the cursor and complete flag, which describe them), and
   * replaces the key, in one transaction. A failure changes nothing. Call it
   * before any storage() writes: a write that lands between its read and its
   * write is lost.
   */
  rekey(from: CryptoKey, to: DataKey): Promise<void>;
  close(): void;
}

const SERVER_ID = /^[A-Za-z0-9-]{1,64}$/;

export function isServerId(id: string): boolean {
  return SERVER_ID.test(id);
}

const DB_VERSION = 1;
const ROWS = "rows";
const OUTBOX = "outbox";
const META = "meta";
const KEY = "key";
const ALL_STORES = [ROWS, OUTBOX, META, KEY];
/** The outbox index that keeps first-put order. */
const BY_SEQ = "seq";
/** The key store's one record. */
const KEY_RECORD = "current";
/** Meta names the storage keeps its own state under; setMeta and meta refuse them. */
const CURSOR = "cursor";
const COMPLETE = "complete";
const RESERVED_META = new Set([CURSOR, COMPLETE]);

interface OutboxRecord extends Sealed {
  seq: number;
}
interface KeyRecord {
  key: CryptoKey;
  fingerprint: string;
}

const rowKey = (r: FeedChange) => `${r.kind}:${r.id}`;

type Step = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => void;

/**
 * Runs `body` on a new transaction and settles when it does: resolves on
 * `complete`, rejects on `abort` (which follows any request error). A throw in
 * `body`, or in a callback wrapped with `step`, aborts the transaction and
 * rejects with what was thrown.
 */
function transact(
  db: IDBDatabase,
  stores: string[],
  mode: IDBTransactionMode,
  body: (tx: IDBTransaction, step: Step) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let thrown: { error: unknown } | null = null;
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(thrown ? thrown.error : (tx.error ?? new Error("storage: transaction aborted")));
    const step: Step =
      (fn) =>
      (...args) => {
        if (thrown) return;
        try {
          fn(...args);
        } catch (error) {
          thrown = { error };
          try {
            tx.abort();
          } catch {
            // Already finished; onabort or oncomplete has the outcome.
          }
        }
      };
    step(body)(tx, step);
  });
}

function validate(c: Commit): void {
  for (const r of c.rows ?? []) {
    if (typeof r?.id !== "string" || typeof r.kind !== "string") {
      throw new TypeError("storage: a row needs a string kind and id");
    }
  }
  for (const m of c.putMutations ?? []) {
    if (typeof m?.mutation?.id !== "string") throw new TypeError("storage: a mutation needs a string id");
  }
}

function refuseReserved(name: string): void {
  if (RESERVED_META.has(name)) throw new TypeError(`storage: meta name "${name}" is reserved`);
}

function accountStorage(db: IDBDatabase, env: AccountDbEnv, key: CryptoKey): SyncStorage {
  const { subtle, random } = env;
  const sealValue = (v: unknown) => seal(subtle, key, v, random);
  let erased = false;
  const refuseAfterErase = () => {
    if (erased) throw new Error("storage: erased");
  };

  return {
    async load(): Promise<StoredAccount> {
      let rowValues: Sealed[] = [];
      let outboxValues: OutboxRecord[] = [];
      let cursor: Sealed | undefined;
      let complete: Sealed | undefined;
      await transact(db, [ROWS, OUTBOX, META], "readonly", (tx, step) => {
        const rows = tx.objectStore(ROWS).getAll();
        rows.onsuccess = step(() => (rowValues = rows.result as Sealed[]));
        const outbox = tx.objectStore(OUTBOX).index(BY_SEQ).getAll();
        outbox.onsuccess = step(() => (outboxValues = outbox.result as OutboxRecord[]));
        const c = tx.objectStore(META).get(CURSOR);
        c.onsuccess = step(() => (cursor = c.result as Sealed | undefined));
        const d = tx.objectStore(META).get(COMPLETE);
        d.onsuccess = step(() => (complete = d.result as Sealed | undefined));
      });
      const [rows, outbox, cursorValue, completeValue] = await Promise.all([
        Promise.all(rowValues.map((v) => unseal(subtle, key, v) as Promise<FeedChange>)),
        Promise.all(outboxValues.map((v) => unseal(subtle, key, v) as Promise<StoredMutation>)),
        cursor ? unseal(subtle, key, cursor) : null,
        complete ? unseal(subtle, key, complete) : false,
      ]);
      if (cursorValue !== null && typeof cursorValue !== "string") throw new TypeError("storage: stored cursor is not a string");
      if (typeof completeValue !== "boolean") throw new TypeError("storage: stored complete is not a boolean");
      return { cursor: cursorValue, complete: completeValue, rows, outbox };
    },

    async commit(c) {
      refuseAfterErase();
      validate(c);
      const rowsIn = c.rows ?? [];
      const puts = c.putMutations ?? [];
      const drops = c.dropMutations ?? [];

      // Seal everything before the transaction opens. Each seal serialises its
      // value synchronously, so the caller's objects are copied on the way in.
      const [rowSeals, putSeals, cursorSeal, completeSeal] = await Promise.all([
        Promise.all(rowsIn.map((r) => (r.deleted ? null : sealValue(r)))),
        Promise.all(puts.map((m) => sealValue(m))),
        c.cursor !== undefined ? sealValue(c.cursor) : undefined,
        c.complete !== undefined ? sealValue(c.complete) : undefined,
      ]);
      // erase() may have run while sealing; it must stay final.
      refuseAfterErase();

      const stores: string[] = [];
      if (c.reset || rowsIn.length > 0) stores.push(ROWS);
      if (puts.length > 0 || drops.length > 0) stores.push(OUTBOX);
      if (cursorSeal || completeSeal) stores.push(META);
      if (stores.length === 0) return;

      await transact(db, stores, "readwrite", (tx, step) => {
        if (stores.includes(ROWS)) {
          const rows = tx.objectStore(ROWS);
          if (c.reset) rows.clear();
          rowsIn.forEach((r, i) => {
            const sealed = rowSeals[i];
            if (sealed) rows.put(sealed, rowKey(r));
            else rows.delete(rowKey(r));
          });
        }
        if (cursorSeal) tx.objectStore(META).put(cursorSeal, CURSOR);
        if (completeSeal) tx.objectStore(META).put(completeSeal, COMPLETE);
        if (!stores.includes(OUTBOX)) return;

        const outbox = tx.objectStore(OUTBOX);
        const writeOutbox = (seqOf: Map<string, number>, nextSeq: number) => {
          puts.forEach((m, i) => {
            const id = m.mutation.id;
            let seq = seqOf.get(id);
            if (seq === undefined) {
              seq = nextSeq++;
              seqOf.set(id, seq);
            }
            outbox.put({ seq, ...putSeals[i]! } satisfies OutboxRecord, id);
          });
          for (const id of drops) outbox.delete(id);
        };
        if (puts.length === 0) return writeOutbox(new Map(), 0);

        // A put of an id already stored keeps its seq; a new id goes after the
        // highest stored. Both are read inside this transaction, so the order
        // holds across reopens and never depends on an in-memory counter.
        const unique = [...new Set(puts.map((m) => m.mutation.id))];
        const seqOf = new Map<string, number>();
        let maxSeq = 0;
        let pending = unique.length + 1;
        const settle = () => {
          pending -= 1;
          if (pending === 0) writeOutbox(seqOf, maxSeq + 1);
        };
        const last = outbox.index(BY_SEQ).openKeyCursor(null, "prev");
        last.onsuccess = step(() => {
          if (last.result) maxSeq = last.result.key as number;
          settle();
        });
        for (const id of unique) {
          const got = outbox.get(id);
          got.onsuccess = step(() => {
            const rec = got.result as OutboxRecord | undefined;
            if (rec) seqOf.set(id, rec.seq);
            settle();
          });
        }
      });
    },

    async erase() {
      // Set before the transaction is created: a commit still sealing sees it
      // and rejects, and one whose transaction already exists runs first,
      // because IndexedDB runs overlapping readwrite transactions in order.
      erased = true;
      await transact(db, ALL_STORES, "readwrite", (tx) => {
        tx.objectStore(KEY).delete(KEY_RECORD);
        for (const s of ALL_STORES) tx.objectStore(s).clear();
      });
    },

    async meta(name) {
      refuseReserved(name);
      let rec: Sealed | undefined;
      await transact(db, [META], "readonly", (tx, step) => {
        const got = tx.objectStore(META).get(name);
        got.onsuccess = step(() => (rec = got.result as Sealed | undefined));
      });
      if (!rec) return null;
      const value = await unseal(subtle, key, rec);
      if (typeof value !== "string") throw new TypeError(`storage: meta "${name}" is not a string`);
      return value;
    },

    async setMeta(name, value) {
      refuseAfterErase();
      refuseReserved(name);
      if (typeof value !== "string") throw new TypeError("storage: a meta value must be a string");
      const sealed = await sealValue(value);
      refuseAfterErase();
      await transact(db, [META], "readwrite", (tx) => {
        tx.objectStore(META).put(sealed, name);
      });
    },
  };
}

function openDatabase(idb: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = idb.open(name, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore(ROWS);
      // unique: two mutations given one seq would fail the write rather than
      // leave their order undefined.
      db.createObjectStore(OUTBOX).createIndex(BY_SEQ, "seq", { unique: true });
      db.createObjectStore(META);
      db.createObjectStore(KEY);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("storage: could not open the database"));
  });
}

export async function openAccountDb(env: AccountDbEnv, serverId: string): Promise<AccountDb> {
  if (!isServerId(serverId)) throw new TypeError("storage: server_id is not [A-Za-z0-9-]{1,64}");
  const db = await openDatabase(env.idb, `potem-${serverId}`);
  const { subtle, random } = env;

  return {
    async storedKey() {
      let rec: KeyRecord | undefined;
      await transact(db, [KEY], "readonly", (tx, step) => {
        const got = tx.objectStore(KEY).get(KEY_RECORD);
        got.onsuccess = step(() => (rec = got.result as KeyRecord | undefined));
      });
      if (!rec) return null;
      if (typeof rec.fingerprint !== "string" || typeof rec.key !== "object" || rec.key === null) {
        throw new TypeError("storage: the stored key record is malformed");
      }
      return { key: rec.key, fingerprint: rec.fingerprint };
    },

    async setKey(k) {
      await transact(db, [KEY], "readwrite", (tx) => {
        // add, not put: replacing a key would strand everything sealed under it.
        tx.objectStore(KEY).add({ key: k.key, fingerprint: k.fingerprint } satisfies KeyRecord, KEY_RECORD);
      });
    },

    storage(key) {
      return accountStorage(db, env, key);
    },

    async rekey(from, to) {
      let outboxIds: IDBValidKey[] = [];
      let outboxRecs: OutboxRecord[] = [];
      let metaNames: IDBValidKey[] = [];
      let metaRecs: Sealed[] = [];
      await transact(db, [OUTBOX, META], "readonly", (tx, step) => {
        const ok = tx.objectStore(OUTBOX).getAllKeys();
        ok.onsuccess = step(() => (outboxIds = ok.result));
        const ov = tx.objectStore(OUTBOX).getAll();
        ov.onsuccess = step(() => (outboxRecs = ov.result as OutboxRecord[]));
        const mk = tx.objectStore(META).getAllKeys();
        mk.onsuccess = step(() => (metaNames = mk.result));
        const mv = tx.objectStore(META).getAll();
        mv.onsuccess = step(() => (metaRecs = mv.result as Sealed[]));
      });

      // The cursor and complete flag describe the rows being dropped, so they go too.
      const keptMeta = metaNames
        .map((name, i) => ({ name, rec: metaRecs[i]! }))
        .filter(({ name }) => !RESERVED_META.has(name as string));
      const reseal = async (rec: Sealed) => seal(subtle, to.key, await unseal(subtle, from, rec), random);
      const [outboxSeals, metaSeals] = await Promise.all([
        Promise.all(outboxRecs.map(reseal)),
        Promise.all(keptMeta.map(({ rec }) => reseal(rec))),
      ]);

      await transact(db, ALL_STORES, "readwrite", (tx) => {
        tx.objectStore(ROWS).clear();
        const outbox = tx.objectStore(OUTBOX);
        outbox.clear();
        outboxIds.forEach((id, i) => outbox.put({ seq: outboxRecs[i]!.seq, ...outboxSeals[i]! } satisfies OutboxRecord, id));
        const meta = tx.objectStore(META);
        meta.clear();
        keptMeta.forEach(({ name }, i) => meta.put(metaSeals[i]!, name));
        // Last, so a failure here proves the earlier writes are rolled back too.
        tx.objectStore(KEY).put({ key: to.key, fingerprint: to.fingerprint } satisfies KeyRecord, KEY_RECORD);
      });
    },

    close() {
      db.close();
    },
  };
}
