// Opens the web app's encrypted storage at start (a web host file: it reaches
// IndexedDB and WebCrypto through what web-host.ts passes in). Design:
// docs/superpowers/specs/2026-11-29-web-m5-offline-design.md, "The key" and
// "Start-up".
//
// 1. A remembered potem.server_id whose database holds a key opens at once,
//    offline, without waiting for the network. The key is checked once the
//    session answers (verifyKey); until then every write waits, so nothing is
//    sealed under a key that is about to be replaced.
// 2. Otherwise the session's data_key and /sync/info's server_id open
//    potem-<server_id>, store the key and remember the id.
// 3. A stored key with another fingerprint belongs to an earlier sign-in to
//    the same server (single-user, so the same account): rekey moves the
//    outbox to the new key and drops the rows, cursor and complete flag. With
//    an empty outbox that is the whole of "replace the key and drop the rows".
//    A failed rekey changes nothing, so the next start can try again.
// 4. No stored key and no network (or signed out): reject.
// 5. An invalid server_id: reject before any database is opened.

import type { Commit, SyncStorage } from "../sync/storage.ts";
import { importDataKey } from "./crypt.ts";
import type { OpenedStorage, Prefs } from "./host.ts";
import { type AccountDb, type AccountDbEnv, openAccountDb } from "./idb-storage.ts";
import { isServerId } from "./server-id.ts";

/** The prefs key that remembers the last server, so the next start can open its database before the network. */
export const SERVER_ID_PREF = "potem.server_id";

export interface OpenWebStorageEnv extends AccountDbEnv {
  prefs: Prefs | null;
  /** The session's data_key (GET /bff/session); null when signed out. Rejects when the BFF can't be reached. */
  session: { dataKey(): Promise<string | null> };
  /** /sync/info's server_id; null when it has none. Rejects when it can't be reached. */
  serverId(): Promise<string | null>;
}

export interface OpenedAccount {
  readonly serverId: string;
  /** Settles once the key check an offline open starts has finished; already settled after an online open. */
  readonly verified: Promise<void>;
  /**
   * Explicit sign-out: forgets the server id, erases the database (key record
   * included) after every call already made on the storage, then closes and
   * deletes it.
   */
  destroy(): Promise<void>;
}

export interface OpenedWebStorage extends OpenedStorage {
  account: OpenedAccount;
}

const checks = new WeakMap<OpenedAccount, (dataKey: string | null) => Promise<void>>();

/**
 * Checks an opened database's key against the session's data_key and re-keys
 * it when the sign-in changed (case 3). null means no network answer: the
 * stored key stays. Either way it releases the writes an offline open held.
 * Rejects, leaving the old key and ciphertexts, when the key can't be imported
 * or the rekey fails.
 */
export function verifyKey(account: OpenedAccount, dataKey: string | null): Promise<void> {
  const check = checks.get(account);
  return check ? check(dataKey) : Promise.reject(new TypeError("open-storage: not an opened account"));
}

function readPref(prefs: Prefs | null): string | null {
  try {
    return prefs?.getItem(SERVER_ID_PREF) ?? null;
  } catch {
    return null;
  }
}

function deleteDatabase(idb: IDBFactory, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const r = idb.deleteDatabase(name);
    r.onsuccess = () => resolve();
    r.onerror = () => reject(r.error ?? new Error("storage: could not delete the database"));
  });
}

/**
 * The page's one SyncStorage over `db`. Calls run one at a time in call order
 * (the AccountDb queues them too; this queue is what lets a call wait for the
 * key check without being overtaken). A re-key swaps the AccountDb instance
 * underneath, so the page keeps the one object it was given.
 */
function openAccount(
  env: OpenWebStorageEnv,
  db: AccountDb,
  serverId: string,
  key: CryptoKey,
  holdWrites: boolean,
): { storage: SyncStorage; account: OpenedAccount } {
  let inner = db.storage(key);
  let tail: Promise<unknown> = Promise.resolve();
  // Writes wait for this (an offline open's pending key check); everything waits for allHold (a key check running).
  let writeHold: Promise<void> | null = null;
  let releaseWrites = () => {};
  if (holdWrites) {
    writeHold = new Promise<void>((resolve) => {
      releaseWrites = () => {
        writeHold = null;
        resolve();
      };
    });
  }
  let allHold: Promise<void> | null = null;

  function enqueue<T>(write: boolean, call: () => Promise<T>): Promise<T> {
    const holdFor = () => allHold ?? (write ? writeHold : null);
    const p = tail.then(async () => {
      for (let h = holdFor(); h; h = holdFor()) await h;
      return call();
    });
    tail = p.catch(() => undefined);
    return p;
  }

  const storage: SyncStorage = {
    load: () => enqueue(false, () => inner.load()),
    commit: (input) => {
      // Copied now: the call may wait for the key check, and a caller may
      // change its objects meanwhile (the contract's call-time copy).
      let c: Commit;
      try {
        c = JSON.parse(JSON.stringify(input)) as Commit;
      } catch (error) {
        return Promise.reject(error);
      }
      return enqueue(true, () => inner.commit(c));
    },
    erase: () => enqueue(true, () => inner.erase()),
    meta: (name) => enqueue(false, () => inner.meta(name)),
    setMeta: (name, value) => enqueue(true, () => inner.setMeta(name, value)),
  };

  let checking: Promise<unknown> = Promise.resolve();
  function check(dataKey: string | null): Promise<void> {
    const run = checking.then(async () => {
      let releaseAll = () => {};
      // Set before the first await: a call not yet handed to the AccountDb
      // waits, so none lands between reading the stored key and the rekey.
      if (dataKey !== null) {
        allHold = new Promise<void>((resolve) => {
          releaseAll = () => {
            allHold = null;
            resolve();
          };
        });
      }
      try {
        if (dataKey === null) return;
        const next = await importDataKey(env.subtle, dataKey);
        const stored = await db.storedKey();
        // null: erased since (an explicit sign-out); nothing to check.
        if (stored === null || stored.fingerprint === next.fingerprint) return;
        await db.rekey(stored.key, next);
        inner = db.storage(next.key);
      } finally {
        releaseAll();
        releaseWrites();
      }
    });
    checking = run.catch(() => undefined);
    return run;
  }

  const account: OpenedAccount = {
    serverId,
    verified: writeHold ?? Promise.resolve(),
    async destroy() {
      try {
        if (readPref(env.prefs) === serverId) env.prefs?.removeItem(SERVER_ID_PREF);
      } catch {
        /* prefs unavailable */
      }
      try {
        await storage.erase();
      } finally {
        db.close();
        await deleteDatabase(env.idb, `potem-${serverId}`);
      }
    },
  };
  checks.set(account, check);
  return { storage, account };
}

async function loaded(
  opened: { storage: SyncStorage; account: OpenedAccount },
  db: AccountDb,
  offline: boolean,
): Promise<OpenedWebStorage> {
  try {
    return { ...opened, saved: await opened.storage.load(), offline };
  } catch (e) {
    db.close();
    throw e;
  }
}

export async function openWebStorage(env: OpenWebStorageEnv): Promise<OpenedWebStorage> {
  const remembered = readPref(env.prefs);
  if (isServerId(remembered)) {
    const db = await openAccountDb(env, remembered);
    const stored = await db.storedKey().catch((e: unknown) => {
      db.close();
      throw e;
    });
    if (stored) {
      const opened = openAccount(env, db, remembered, stored.key, true);
      // load() is queued before the check starts, so it reads what this key sealed.
      const result = loaded(opened, db, true);
      // Any failure to reach the session counts as no network: the stored key stays.
      void env.session
        .dataKey()
        .then(
          (k) => verifyKey(opened.account, k),
          () => verifyKey(opened.account, null),
        )
        .catch((e: unknown) => console.warn("storage key check failed", e));
      return result;
    }
    // A database without a key (a start that never finished): take the online path.
    db.close();
  }

  const dataKey = await env.session.dataKey();
  if (dataKey === null) throw new Error("open-storage: signed out");
  const serverId = await env.serverId();
  if (!isServerId(serverId)) throw new TypeError("open-storage: /sync/info has no valid server_id");
  const next = await importDataKey(env.subtle, dataKey);
  const db = await openAccountDb(env, serverId);
  try {
    const stored = await db.storedKey();
    if (stored === null) await db.setKey(next);
    else if (stored.fingerprint !== next.fingerprint) await db.rekey(stored.key, next);
  } catch (e) {
    db.close();
    throw e;
  }
  try {
    env.prefs?.setItem(SERVER_ID_PREF, serverId);
  } catch (e) {
    console.warn("could not remember the server id", e);
  }
  return loaded(openAccount(env, db, serverId, next.key, false), db, false);
}
