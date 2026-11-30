import type { FeedChange } from "../sync/feed.ts";
import type { Commit, StoredAccount, StoredMutation, SyncStorage } from "../sync/storage.ts";
import { type DataKey, type Sealed, seal, unseal } from "./crypt.ts";
import { DEADLINES_META } from "./offline.ts";
import { isServerId } from "./server-id.ts";

// The web app's SyncStorage: one IndexedDB database per server, every value
// AES-GCM sealed under the account's key (crypt.ts) and bound to its record:
// "<store>:<key>" is the additional data, so a value copied to another key or
// store won't unseal. Only IndexedDB keys are in the clear: "<kind>:<id>" for
// rows, the mutation id for the outbox, the meta name, and the outbox's `seq`. Design: docs/superpowers/specs/2026-11-29-web-m5-offline-design.md,
// "The database" and "The key".
//
// WebCrypto is async and an IndexedDB transaction can't wait on it (it commits
// once no request is pending), so every write seals all its values first and
// then opens one transaction. A failure before the transaction writes nothing;
// a failure inside it aborts it.
//
// Every call, read or write, from every storage() instance and the AccountDb
// itself, runs through one queue in call order. Without it a write applies
// when its sealing finishes: a commit with nothing to seal (the lapse reset)
// would land before a large commit called earlier, and the earlier commit's
// rows would survive the reset.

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
  /** A SyncStorage over this database under `key`. Every instance shares one write order and one erase. */
  storage(key: CryptoKey): SyncStorage;
  /**
   * Decrypts the outbox and meta under `from`, re-encrypts under `to.key`, drops
   * the rows, and replaces the key, in one transaction. The cursor and complete
   * flag go with the rows: a cursor kept over an empty mirror would make the
   * next pull incremental over nothing. The saved session deadlines go too:
   * they were the earlier sign-in's. Rejects, changing nothing, when `from`
   * is not the stored key (checked even when there is nothing else to decrypt)
   * or any step fails.
   */
  rekey(from: CryptoKey, to: DataKey): Promise<void>;
  close(): void;
}

export { isServerId };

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
/** A known value sealed under the stored key, so rekey can tell a wrong `from` with nothing else to decrypt. */
const KEY_CHECK = "key_check";
const KEY_CHECK_VALUE = "potem-key-check";
const RESERVED_META = new Set([CURSOR, COMPLETE, KEY_CHECK]);
/** Meta a rekey drops with the rows: the cursor and complete flag describe them, and the deadlines were the earlier sign-in's (offline.ts DEADLINES_META). */
const DROPPED_ON_REKEY = new Set([...RESERVED_META, DEADLINES_META]);

interface OutboxRecord extends Sealed {
  seq: number;
}
interface KeyRecord {
  key: CryptoKey;
  fingerprint: string;
}

const rowKey = (r: FeedChange) => `${r.kind}:${r.id}`;
/** The additional data a record's ciphertext is bound to. */
const record = (store: string, key: IDBValidKey) => `${store}:${String(key)}`;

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

/** What every storage() instance of one AccountDb shares. */
interface Shared {
  /** Runs `fn` after every call queued before it, whatever their outcome. */
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Throws once any instance has erased. Call it inside `run`. */
  refuseAfterErase(): void;
  markErased(): void;
}

function sharedState(): Shared {
  let tail: Promise<unknown> = Promise.resolve();
  let erased = false;
  return {
    run(fn) {
      const p = tail.then(fn);
      tail = p.catch(() => undefined);
      return p;
    },
    refuseAfterErase() {
      if (erased) throw new Error("storage: erased");
    },
    markErased() {
      erased = true;
    },
  };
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

function accountStorage(db: IDBDatabase, env: AccountDbEnv, key: CryptoKey, shared: Shared): SyncStorage {
  const { subtle, random } = env;
  const sealValue = (store: string, k: IDBValidKey, v: unknown) => seal(subtle, key, v, random, record(store, k));
  const unsealValue = (store: string, k: IDBValidKey, v: Sealed) => unseal(subtle, key, v, record(store, k));
  const { run, refuseAfterErase } = shared;

  return {
    load: () =>
      run(async (): Promise<StoredAccount> => {
        let rowKeys: IDBValidKey[] = [];
        let rowValues: Sealed[] = [];
        let outboxKeys: IDBValidKey[] = [];
        let outboxValues: OutboxRecord[] = [];
        let cursor: Sealed | undefined;
        let complete: Sealed | undefined;
        await transact(db, [ROWS, OUTBOX, META], "readonly", (tx, step) => {
          const rk = tx.objectStore(ROWS).getAllKeys();
          rk.onsuccess = step(() => (rowKeys = rk.result));
          const rows = tx.objectStore(ROWS).getAll();
          rows.onsuccess = step(() => (rowValues = rows.result as Sealed[]));
          // The index's primary keys, in the index's (seq) order, as getAll returns the values.
          const ok = tx.objectStore(OUTBOX).index(BY_SEQ).getAllKeys();
          ok.onsuccess = step(() => (outboxKeys = ok.result));
          const outbox = tx.objectStore(OUTBOX).index(BY_SEQ).getAll();
          outbox.onsuccess = step(() => (outboxValues = outbox.result as OutboxRecord[]));
          const c = tx.objectStore(META).get(CURSOR);
          c.onsuccess = step(() => (cursor = c.result as Sealed | undefined));
          const d = tx.objectStore(META).get(COMPLETE);
          d.onsuccess = step(() => (complete = d.result as Sealed | undefined));
        });
        const [rows, outbox, cursorValue, completeValue] = await Promise.all([
          Promise.all(rowValues.map((v, i) => unsealValue(ROWS, rowKeys[i]!, v) as Promise<FeedChange>)),
          Promise.all(outboxValues.map((v, i) => unsealValue(OUTBOX, outboxKeys[i]!, v) as Promise<StoredMutation>)),
          cursor ? unsealValue(META, CURSOR, cursor) : null,
          complete ? unsealValue(META, COMPLETE, complete) : false,
        ]);
        if (cursorValue !== null && typeof cursorValue !== "string") throw new TypeError("storage: stored cursor is not a string");
        if (typeof completeValue !== "boolean") throw new TypeError("storage: stored complete is not a boolean");
        return { cursor: cursorValue, complete: completeValue, rows, outbox };
      }),

    commit: (input) => {
      // Copied at call time, as memoryStorage does: the body runs later in the
      // queue, and a caller may change its objects before then. A JSON round
      // trip keeps a bad id bad (7 stays 7, a missing one stays missing), so
      // validation of the copy still refuses it.
      let c: Commit;
      try {
        c = JSON.parse(JSON.stringify(input)) as Commit;
      } catch (error) {
        return Promise.reject(error);
      }
      return run(async () => {
        refuseAfterErase();
        validate(c);
        const rowsIn = c.rows ?? [];
        const puts = c.putMutations ?? [];
        const drops = c.dropMutations ?? [];

        // Seal everything before the transaction opens. The queue holds later
        // calls until this one's transaction settles.
        const [rowSeals, putSeals, cursorSeal, completeSeal] = await Promise.all([
          Promise.all(rowsIn.map((r) => (r.deleted ? null : sealValue(ROWS, rowKey(r), r)))),
          Promise.all(puts.map((m) => sealValue(OUTBOX, m.mutation.id, m))),
          c.cursor !== undefined ? sealValue(META, CURSOR, c.cursor) : undefined,
          c.complete !== undefined ? sealValue(META, COMPLETE, c.complete) : undefined,
        ]);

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
      });
    },

    // Queued behind every call made before it, so nothing an earlier commit
    // writes survives; marks the AccountDb erased, so every instance's later
    // writes reject.
    erase: () =>
      run(async () => {
        shared.markErased();
        await transact(db, ALL_STORES, "readwrite", (tx) => {
          tx.objectStore(KEY).delete(KEY_RECORD);
          for (const s of ALL_STORES) tx.objectStore(s).clear();
        });
      }),

    meta: (name) =>
      run(async () => {
        refuseReserved(name);
        let rec: Sealed | undefined;
        await transact(db, [META], "readonly", (tx, step) => {
          const got = tx.objectStore(META).get(name);
          got.onsuccess = step(() => (rec = got.result as Sealed | undefined));
        });
        if (!rec) return null;
        const value = await unsealValue(META, name, rec);
        if (typeof value !== "string") throw new TypeError(`storage: meta "${name}" is not a string`);
        return value;
      }),

    setMeta: (name, value) =>
      run(async () => {
        refuseAfterErase();
        refuseReserved(name);
        if (typeof value !== "string") throw new TypeError("storage: a meta value must be a string");
        const sealed = await sealValue(META, name, value);
        await transact(db, [META], "readwrite", (tx) => {
          tx.objectStore(META).put(sealed, name);
        });
      }),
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
    req.onsuccess = () => {
      const db = req.result;
      // Another tab deleting or upgrading the database waits until every open
      // connection closes; closing here lets it go ahead. This page's later
      // calls then reject.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error ?? new Error("storage: could not open the database"));
  });
}

export async function openAccountDb(env: AccountDbEnv, serverId: string): Promise<AccountDb> {
  if (!isServerId(serverId)) throw new TypeError("storage: server_id is not [A-Za-z0-9-]{1,64}");
  const db = await openDatabase(env.idb, `potem-${serverId}`);
  const { subtle, random } = env;
  const shared = sharedState();
  const { run, refuseAfterErase } = shared;

  return {
    storedKey: () =>
      run(async () => {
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
      }),

    setKey: (k) =>
      run(async () => {
        refuseAfterErase();
        const check = await seal(subtle, k.key, KEY_CHECK_VALUE, random, record(META, KEY_CHECK));
        await transact(db, [KEY, META], "readwrite", (tx) => {
          // add, not put: replacing a key would strand everything sealed under it.
          tx.objectStore(KEY).add({ key: k.key, fingerprint: k.fingerprint } satisfies KeyRecord, KEY_RECORD);
          tx.objectStore(META).put(check, KEY_CHECK);
        });
      }),

    storage(key) {
      return accountStorage(db, env, key, shared);
    },

    rekey: (from, to) =>
      run(async () => {
        refuseAfterErase();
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

        // `from` must open the check value first, so a wrong key is refused even
        // with an empty outbox and no other meta.
        const checkAt = metaNames.indexOf(KEY_CHECK);
        if (checkAt < 0) throw new Error("storage: no key check stored; nothing to rekey from");
        if ((await unseal(subtle, from, metaRecs[checkAt]!, record(META, KEY_CHECK))) !== KEY_CHECK_VALUE) {
          throw new Error("storage: the key check does not match");
        }

        const keptMeta = metaNames
          .map((name, i) => ({ name, rec: metaRecs[i]! }))
          .filter(({ name }) => !DROPPED_ON_REKEY.has(name as string));
        // Same record, new key: the additional data doesn't change.
        const reseal = async (store: string, k: IDBValidKey, rec: Sealed) =>
          seal(subtle, to.key, await unseal(subtle, from, rec, record(store, k)), random, record(store, k));
        const [check, outboxSeals, metaSeals] = await Promise.all([
          seal(subtle, to.key, KEY_CHECK_VALUE, random, record(META, KEY_CHECK)),
          Promise.all(outboxRecs.map((rec, i) => reseal(OUTBOX, outboxIds[i]!, rec))),
          Promise.all(keptMeta.map(({ name, rec }) => reseal(META, name, rec))),
        ]);

        await transact(db, ALL_STORES, "readwrite", (tx) => {
          tx.objectStore(ROWS).clear();
          const outbox = tx.objectStore(OUTBOX);
          outbox.clear();
          outboxIds.forEach((id, i) => outbox.put({ seq: outboxRecs[i]!.seq, ...outboxSeals[i]! } satisfies OutboxRecord, id));
          const meta = tx.objectStore(META);
          meta.clear();
          keptMeta.forEach(({ name }, i) => meta.put(metaSeals[i]!, name));
          meta.put(check, KEY_CHECK);
          // Last, so a failure here proves the earlier writes are rolled back too.
          tx.objectStore(KEY).put({ key: to.key, fingerprint: to.fingerprint } satisfies KeyRecord, KEY_RECORD);
        });
      }),

    close() {
      db.close();
    },
  };
}
