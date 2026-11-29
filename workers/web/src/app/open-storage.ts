// Opens the web app's encrypted storage at start (a web host file: it reaches
// IndexedDB and WebCrypto through what web-host.ts passes in). Design:
// docs/superpowers/specs/2026-11-29-web-m5-offline-design.md, "The key" and
// "Start-up".
//
// 1. A remembered potem.server_id whose database holds a key opens at once,
//    offline, without waiting for the network. The key and the server are
//    checked once the session and /sync/info answer (keyCheck, verifyKey).
// 2. Otherwise the session's data_key and /sync/info's server_id open
//    potem-<server_id>, store the key and remember the id.
// 3. A stored key with another fingerprint belongs to an earlier sign-in to
//    the same server (single-user, so the same account): rekey moves the
//    outbox to the new key and drops the rows, cursor and complete flag. With
//    an empty outbox that is the whole of "replace the key and drop the rows".
//    A failed rekey changes nothing, so the next start can try again.
// 4. No stored key and no network (or signed out): reject.
// 5. An invalid server_id: reject before any database is opened.
//
// A database opened offline whose server turns out to be another one is
// never re-keyed: its edits were for the old server. Nothing more is written
// to it; it is destroyed and potem-<new id> opened in its place, and keyCheck
// reports how many unsent edits went with it.

import type { Commit, SyncStorage } from "../sync/storage.ts";
import { type DataKey, importDataKey } from "./crypt.ts";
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

/** What the network said about an open database's key and server. */
export type KeyCheck =
  /** No answer from the session or /sync/info: the stored key stays and writes go ahead under it. */
  | { status: "unchecked" }
  /** The stored key is the session's (or was set from it at an online open). */
  | { status: "same" }
  /** A new sign-in to the same server: the outbox was moved to the new key, the rows dropped. */
  | { status: "rekeyed" }
  /**
   * The database belongs to server `from`, the session to `to`. Nothing more
   * was written to potem-<from>; it was destroyed with its `unsent` edits, and
   * when `switched`, the storage now writes to potem-<to>. The page must drop
   * what it showed or queued from the old database.
   */
  | { status: "wrong_server"; from: string; to: string; unsent: number; switched: boolean };

export interface OpenedAccount {
  /** The server whose database the storage writes to now. */
  readonly serverId: string;
  /**
   * Explicit sign-out: forgets the server id, erases the database (key record
   * included) after every call already made on the storage, then closes and
   * deletes it.
   */
  destroy(): Promise<void>;
}

export interface OpenedWebStorage extends OpenedStorage {
  account: OpenedAccount;
  /**
   * The key check's result. Settled already after an online open; after an
   * offline open it settles once the network answers (or fails to). `saved`
   * was read before it: after "rekeyed" or "wrong_server" the rows in `saved`
   * are no longer on disk, so re-read storage before trusting them.
   */
  keyCheck: Promise<KeyCheck>;
}

/** The answers a key check needs: either null means no network answer. */
export interface NetworkAnswer {
  dataKey: string | null;
  serverId: string | null;
}

interface Internals {
  check(answer: NetworkAnswer): Promise<KeyCheck>;
  switchTo(serverId: string, key: DataKey): Promise<boolean>;
}
const internals = new WeakMap<OpenedAccount, Internals>();

/**
 * Checks an opened database against the network's answer; run it before the
 * first pull. A new sign-in to the same server re-keys (case 3). A different
 * server is refused: no re-key, and every later write rejects until the
 * database is replaced (openWebStorage's own check does that). No answer
 * keeps the stored key. Every outcome releases the pull commits an offline
 * open held. Once it has checked a real answer it does nothing more and
 * returns that result. Rejects, leaving the old key and ciphertexts, when the
 * key can't be imported or the rekey fails.
 */
export function verifyKey(account: OpenedAccount, answer: NetworkAnswer): Promise<KeyCheck> {
  const i = internals.get(account);
  return i ? i.check(answer) : Promise.reject(new TypeError("open-storage: not an opened account"));
}

function readPref(prefs: Prefs | null): string | null {
  try {
    return prefs?.getItem(SERVER_ID_PREF) ?? null;
  } catch {
    return null;
  }
}

function writePref(prefs: Prefs | null, serverId: string): void {
  try {
    prefs?.setItem(SERVER_ID_PREF, serverId);
  } catch (e) {
    console.warn("could not remember the server id", e);
  }
}

function forgetPref(prefs: Prefs | null, serverId: string): void {
  try {
    if (readPref(prefs) === serverId) prefs?.removeItem(SERVER_ID_PREF);
  } catch {
    /* prefs unavailable */
  }
}

function deleteDatabase(idb: IDBFactory, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const r = idb.deleteDatabase(name);
    r.onsuccess = () => resolve();
    r.onerror = () => reject(r.error ?? new Error("storage: could not delete the database"));
  });
}

/** Whether the database exists; null when the browser can't say (no indexedDB.databases()). */
async function databaseExists(idb: IDBFactory, name: string): Promise<boolean | null> {
  if (typeof idb.databases !== "function") return null;
  try {
    return (await idb.databases()).some((d) => d.name === name);
  } catch {
    return null;
  }
}

/** Opens potem-<serverId> under `key`: stores it, or re-keys an earlier sign-in's database. */
async function openKeyed(env: OpenWebStorageEnv, serverId: string, key: DataKey): Promise<{ db: AccountDb; check: KeyCheck }> {
  const db = await openAccountDb(env, serverId);
  try {
    const stored = await db.storedKey();
    if (stored === null) {
      await db.setKey(key);
      return { db, check: { status: "same" } };
    }
    if (stored.fingerprint === key.fingerprint) return { db, check: { status: "same" } };
    await db.rekey(stored.key, key);
    return { db, check: { status: "rekeyed" } };
  } catch (e) {
    db.close();
    throw e;
  }
}

/** A pull's commit (rows, cursor, complete or a reset), as opposed to an outbox write. */
const isPullCommit = (c: Commit) =>
  c.reset === true || (c.rows?.length ?? 0) > 0 || c.cursor !== undefined || c.complete !== undefined;

/**
 * The page's one SyncStorage. Calls run one at a time in call order (the main
 * lane), except a pull's commits on a database opened offline: those wait in
 * their own lane, in order, until the key check settles. A pull racing a
 * re-key would otherwise land rows the re-key then drops, under a cursor that
 * claims them. Outbox and meta writes don't wait: a re-key re-seals the whole
 * outbox and meta after them, so an offline edit is on disk at once. While
 * the check itself runs, every call not yet handed to the AccountDb waits.
 * A re-key or a server switch swaps the AccountDb instance underneath, so the
 * page keeps the one object it was given.
 */
function openAccount(
  env: OpenWebStorageEnv,
  firstDb: AccountDb,
  firstServer: string,
  key: CryptoKey,
  opened: KeyCheck | null,
): { storage: SyncStorage; account: OpenedAccount } {
  let db = firstDb;
  let serverId = firstServer;
  let inner = db.storage(key);
  // Set when the database turned out to be another server's: writes reject.
  let refused: Error | null = null;
  // An offline open's pending check: pull commits wait for it.
  let pullHold: Promise<void> | null = null;
  let releasePulls = () => {};
  if (opened === null) {
    pullHold = new Promise<void>((resolve) => {
      releasePulls = () => {
        pullHold = null;
        resolve();
      };
    });
  }
  // A check or switch running: every call waits.
  let allHold: Promise<void> | null = null;
  const holdAll = () => {
    let release = () => {};
    allHold = new Promise<void>((resolve) => {
      release = () => {
        allHold = null;
        resolve();
      };
    });
    return release;
  };

  let tail: Promise<unknown> = Promise.resolve();
  function enqueue<T>(write: boolean, call: () => Promise<T>): Promise<T> {
    const p = tail.then(async () => {
      while (allHold) await allHold;
      if (write && refused) throw refused;
      return call();
    });
    tail = p.catch(() => undefined);
    return p;
  }

  // Pull commits waiting for the check; they join the main lane in order.
  let pullTail: Promise<void> = Promise.resolve();
  let pullsWaiting = 0;
  function commitPull(c: Commit): Promise<void> {
    pullsWaiting += 1;
    let result!: Promise<void>;
    const joined = pullTail.then(async () => {
      while (pullHold) await pullHold;
      pullsWaiting -= 1;
      result = enqueue(true, () => inner.commit(c));
    });
    pullTail = joined;
    return joined.then(() => result);
  }

  const storage: SyncStorage = {
    load: () => enqueue(false, () => inner.load()),
    commit: (input) => {
      // Copied now: the call may wait, and a caller may change its objects
      // meanwhile (the contract's call-time copy).
      let c: Commit;
      try {
        c = JSON.parse(JSON.stringify(input)) as Commit;
      } catch (error) {
        return Promise.reject(error);
      }
      if (isPullCommit(c) && (pullHold || pullsWaiting > 0)) return commitPull(c);
      return enqueue(true, () => inner.commit(c));
    },
    erase: () => enqueue(true, () => inner.erase()),
    meta: (name) => enqueue(false, () => inner.meta(name)),
    setMeta: (name, value) => enqueue(true, () => inner.setMeta(name, value)),
  };

  let checked: KeyCheck | null = opened;
  let checking: Promise<unknown> = Promise.resolve();
  function check(answer: NetworkAnswer): Promise<KeyCheck> {
    const run = checking.then(async (): Promise<KeyCheck> => {
      if (checked) return checked;
      const { dataKey, serverId: answered } = answer;
      if (dataKey === null || answered === null) {
        releasePulls();
        return { status: "unchecked" };
      }
      // Set before the first await: a call not yet handed to the AccountDb
      // waits, so none lands between reading the stored key and the rekey.
      const releaseAll = holdAll();
      try {
        if (answered !== serverId) {
          refused = new Error(`storage: this database belongs to another server (${serverId}, not ${answered})`);
          const unsent = (await inner.load()).outbox.filter((m) => m.state === "unsent").length;
          return (checked = { status: "wrong_server", from: serverId, to: answered, unsent, switched: false });
        }
        const next = await importDataKey(env.subtle, dataKey);
        const stored = await db.storedKey();
        // null: erased since (an explicit sign-out); nothing to check.
        if (stored === null || stored.fingerprint === next.fingerprint) return (checked = { status: "same" });
        await db.rekey(stored.key, next);
        inner = db.storage(next.key);
        return (checked = { status: "rekeyed" });
      } finally {
        releaseAll();
        releasePulls();
      }
    });
    checking = run.catch(() => undefined);
    return run;
  }

  /** Destroys the refused database and opens potem-<to> under `next` in its place. false when that fails (writes keep rejecting). */
  function switchTo(to: string, next: DataKey): Promise<boolean> {
    const run = checking.then(async () => {
      const releaseAll = holdAll();
      try {
        const from = serverId;
        await inner.erase().catch((e: unknown) => console.warn("could not erase the other server's database", e));
        db.close();
        forgetPref(env.prefs, from);
        await deleteDatabase(env.idb, `potem-${from}`).catch((e: unknown) =>
          console.warn("could not delete the other server's database", e),
        );
        const fresh = await openKeyed(env, to, next);
        db = fresh.db;
        serverId = to;
        inner = db.storage(next.key);
        refused = null;
        writePref(env.prefs, to);
        return true;
      } catch (e) {
        console.warn("could not open the new server's database", e);
        return false;
      } finally {
        releaseAll();
      }
    });
    checking = run.catch(() => undefined);
    return run;
  }

  const account: OpenedAccount = {
    get serverId() {
      return serverId;
    },
    async destroy() {
      forgetPref(env.prefs, serverId);
      try {
        await storage.erase();
      } finally {
        db.close();
        await deleteDatabase(env.idb, `potem-${serverId}`);
      }
    },
  };
  internals.set(account, { check, switchTo });
  return { storage, account };
}

async function loaded(
  opened: { storage: SyncStorage; account: OpenedAccount },
  db: AccountDb,
  offline: boolean,
  keyCheck: () => Promise<KeyCheck>,
): Promise<OpenedWebStorage> {
  let saved;
  try {
    saved = await opened.storage.load();
  } catch (e) {
    db.close();
    throw e;
  }
  return { ...opened, saved, offline, keyCheck: keyCheck() };
}

/** The background check of an offline open: the session, then /sync/info, then verifyKey, then a server switch if needed. */
async function checkOnline(env: OpenWebStorageEnv, account: OpenedAccount): Promise<KeyCheck> {
  let answer: NetworkAnswer = { dataKey: null, serverId: null };
  try {
    const dataKey = await env.session.dataKey();
    if (dataKey !== null) {
      const id = await env.serverId();
      answer = { dataKey, serverId: isServerId(id) ? id : null };
    }
  } catch {
    // Any failure to reach them counts as no network: the stored key stays.
  }
  try {
    const result = await verifyKey(account, answer);
    if (result.status !== "wrong_server") return result;
    const next = await importDataKey(env.subtle, answer.dataKey!);
    return { ...result, switched: await internals.get(account)!.switchTo(result.to, next) };
  } catch (e) {
    console.warn("storage key check failed", e);
    return { status: "unchecked" };
  }
}

export async function openWebStorage(env: OpenWebStorageEnv): Promise<OpenedWebStorage> {
  const remembered = readPref(env.prefs);
  // Probing a database that isn't there would create an empty one.
  if (isServerId(remembered) && (await databaseExists(env.idb, `potem-${remembered}`)) !== false) {
    const db = await openAccountDb(env, remembered);
    const stored = await db.storedKey().catch((e: unknown) => {
      db.close();
      throw e;
    });
    if (stored) {
      const opened = openAccount(env, db, remembered, stored.key, null);
      // load() is queued before the check starts, so it reads what this key sealed.
      return loaded(opened, db, true, () => checkOnline(env, opened.account));
    }
    // A database without a key is empty or erased: nothing in it is readable.
    db.close();
    await deleteDatabase(env.idb, `potem-${remembered}`).catch(() => undefined);
  }

  const dataKey = await env.session.dataKey();
  if (dataKey === null) throw new Error("open-storage: signed out");
  const serverId = await env.serverId();
  if (!isServerId(serverId)) throw new TypeError("open-storage: /sync/info has no valid server_id");
  const next = await importDataKey(env.subtle, dataKey);
  const { db, check } = await openKeyed(env, serverId, next);
  writePref(env.prefs, serverId);
  return loaded(openAccount(env, db, serverId, next.key, check), db, false, () => Promise.resolve(check));
}
