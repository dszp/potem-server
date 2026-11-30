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
import { type KeyCheck, NetworkError, type OpenedStorage, type Prefs } from "./host.ts";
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

export type { KeyCheck } from "./host.ts";

export interface OpenedAccount {
  /** The server whose database the storage writes to now. */
  readonly serverId: string;
  /**
   * Explicit sign-out: erases the database (key record included) after every
   * call already made on the storage, forgets the server id, then closes and
   * deletes it. Succeeds while writes are refused after a server switch.
   */
  destroy(): Promise<void>;
}

export interface OpenedWebStorage extends OpenedStorage {
  account: OpenedAccount;
}

/** The answers a key check needs: either null means no network answer. */
export interface NetworkAnswer {
  dataKey: string | null;
  serverId: string | null;
}

const checks = new WeakMap<OpenedAccount, (answer: NetworkAnswer) => Promise<KeyCheck>>();

/**
 * Checks an opened database against the network's answer; run it before the
 * first pull, whenever the page first reaches the network. A new sign-in to
 * the same server re-keys (case 3). A different server is never re-keyed: its
 * database is destroyed and potem-<new id> opened, and every write issued
 * until the page calls acknowledgeWrongServer() rejects. No answer keeps the
 * stored key and returns "unchecked" without settling keyCheck, so a later
 * call can still check. Every outcome releases the pull commits an offline
 * open held. Once it has checked a real answer it does nothing more and
 * returns that result. Rejects, leaving the old key and ciphertexts, when the
 * key can't be imported or the rekey fails.
 */
export function verifyKey(account: OpenedAccount, answer: NetworkAnswer): Promise<KeyCheck> {
  const check = checks.get(account);
  return check ? check(answer) : Promise.reject(new TypeError("open-storage: not an opened account"));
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

/**
 * Deletes the database. Rejects when another connection blocks it (a page
 * that doesn't close on versionchange): the delete then finishes only once
 * that connection closes, and waiting for it would stall every storage call.
 */
function deleteDatabase(idb: IDBFactory, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const r = idb.deleteDatabase(name);
    r.onsuccess = () => resolve();
    r.onerror = () => reject(r.error ?? new Error("storage: could not delete the database"));
    r.onblocked = () => reject(new Error(`storage: deleting ${name} is blocked by another connection`));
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
 * outbox and meta after them, so an offline edit is on disk at once. While a
 * check or a server switch runs, every call not yet handed to the AccountDb
 * waits. A re-key or a switch swaps the AccountDb instance underneath, so the
 * page keeps the one object it was given.
 *
 * Every write is stamped with a generation when it is issued. Finding another
 * server's database starts a new generation and refuses writes; so does the
 * page's acknowledgement, which ends the refusal. A write issued before that
 * acknowledgement can't land, however late it reaches the AccountDb: it was
 * made against the old server's data. Erase is never refused.
 */
function openAccount(
  env: OpenWebStorageEnv,
  firstDb: AccountDb,
  firstServer: string,
  key: CryptoKey,
  opened: KeyCheck | null,
): OpenedWebStorageParts {
  let db = firstDb;
  let serverId = firstServer;
  let inner = db.storage(key);
  let generation = 0;
  // Set from finding another server's database until the page acknowledges it.
  let refused: Error | null = null;
  let switched = false;
  // Set by destroy (explicit sign-out): a switch must not write a key or a server id back.
  let destroyed = false;
  // Set by close (another tab takes over): the database is that tab's now.
  let closed = false;

  let resolveKeyCheck: (c: KeyCheck) => void = () => {};
  const keyCheck = new Promise<KeyCheck>((resolve) => (resolveKeyCheck = resolve));
  let checked: KeyCheck | null = null;
  const settle = (c: KeyCheck): KeyCheck => {
    checked = c;
    resolveKeyCheck(c);
    return c;
  };
  if (opened) settle(opened);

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

  type Kind = "read" | "write" | "erase";
  let tail: Promise<unknown> = Promise.resolve();
  function enqueue<T>(kind: Kind, call: () => Promise<T>, issued = generation): Promise<T> {
    const afterClose = closed;
    const p = tail.then(async () => {
      if (afterClose) throw new Error("storage: closed; another tab has the database");
      while (allHold) await allHold;
      if (kind === "write") {
        if (refused) throw refused;
        if (issued !== generation) throw new Error("storage: written before the server changed");
      }
      return call();
    });
    tail = p.catch(() => undefined);
    return p;
  }

  // Pull commits waiting for the check; they join the main lane in order.
  let pullTail: Promise<void> = Promise.resolve();
  let pullsWaiting = 0;
  function commitPull(c: Commit): Promise<void> {
    const issued = generation;
    pullsWaiting += 1;
    let result!: Promise<void>;
    const joined = pullTail.then(async () => {
      while (pullHold) await pullHold;
      pullsWaiting -= 1;
      result = enqueue("write", () => inner.commit(c), issued);
    });
    pullTail = joined;
    return joined.then(() => result);
  }

  const storage: SyncStorage = {
    load: () => enqueue("read", () => inner.load()),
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
      return enqueue("write", () => inner.commit(c));
    },
    erase: () => enqueue("erase", () => inner.erase()),
    meta: (name) => enqueue("read", () => inner.meta(name)),
    setMeta: (name, value) => enqueue("write", () => inner.setMeta(name, value)),
  };

  /**
   * Destroys the other server's database and opens potem-<to> under `next`.
   * false when that fails (writes stay refused). When neither the erase nor
   * the delete went through, potem-<from> may still hold its rows, outbox and
   * key record: the switch stops there, keeping the server id and its pref, so
   * a sign-out's destroy() deletes it again and the next start finds it and
   * switches again. A blocked delete after a good erase leaves only an empty
   * database, which the pending delete removes once the other connection closes.
   */
  async function switchTo(to: string, next: DataKey): Promise<boolean> {
    const from = serverId;
    try {
      let erased = true;
      await inner.erase().catch((e: unknown) => {
        erased = false;
        console.warn("could not erase the other server's database", e);
      });
      db.close();
      let deleted = true;
      await deleteDatabase(env.idb, `potem-${from}`).catch((e: unknown) => {
        deleted = false;
        console.warn("could not delete the other server's database", e);
      });
      if (!erased && !deleted) return false;
      forgetPref(env.prefs, from);
      if (destroyed) return false;
      const fresh = await openKeyed(env, to, next);
      if (destroyed) {
        fresh.db.close();
        await deleteDatabase(env.idb, `potem-${to}`).catch(() => undefined);
        return false;
      }
      db = fresh.db;
      serverId = to;
      inner = db.storage(next.key);
      writePref(env.prefs, to);
      return true;
    } catch (e) {
      console.warn("could not open the new server's database", e);
      return false;
    }
  }

  let checking: Promise<unknown> = Promise.resolve();
  function check(answer: NetworkAnswer): Promise<KeyCheck> {
    const run = checking.then(async (): Promise<KeyCheck> => {
      if (checked) return checked;
      // Closed: the database is another tab's, and only that tab may re-key, switch or delete it.
      if (closed) return { status: "unchecked" };
      const { dataKey, serverId: answered } = answer;
      if (dataKey === null || answered === null) {
        releasePulls();
        return { status: "unchecked" };
      }
      // Set before the first await: a call not yet handed to the AccountDb
      // waits, so none lands between reading the stored key and the rekey.
      const releaseAll = holdAll();
      try {
        const next = await importDataKey(env.subtle, dataKey);
        if (answered !== serverId) {
          refused = new Error(`storage: this database belongs to another server (${serverId}, not ${answered})`);
          generation += 1;
          const from = serverId;
          const unsent = await inner
            .load()
            .then((a) => a.outbox.filter((m) => m.state === "unsent").length)
            .catch(() => null);
          switched = await switchTo(answered, next);
          return settle({ status: "wrong_server", from, to: answered, unsent, switched });
        }
        const stored = await db.storedKey();
        // null: erased since (an explicit sign-out); nothing to check.
        if (stored === null || stored.fingerprint === next.fingerprint) return settle({ status: "same" });
        await db.rekey(stored.key, next);
        inner = db.storage(next.key);
        return settle({ status: "rekeyed" });
      } catch (e) {
        // The old key and ciphertexts stay; keyCheck must not hang on it.
        settle({ status: "failed" });
        throw e;
      } finally {
        releaseAll();
        releasePulls();
      }
    });
    checking = run.catch(() => undefined);
    return run;
  }

  /** The session, then /sync/info, then check(); a failure to reach either counts as no answer. */
  async function recheck(): Promise<KeyCheck> {
    if (checked) return checked;
    if (closed) return { status: "unchecked" };
    let answer: NetworkAnswer = { dataKey: null, serverId: null };
    let cause: "network" | "server" = "server";
    try {
      const dataKey = await env.session.dataKey();
      if (dataKey !== null) {
        const id = await env.serverId();
        answer = { dataKey, serverId: isServerId(id) ? id : null };
      }
    } catch (e) {
      // No answer: the stored key stays. Only a request that got none at all is the network's.
      cause = e instanceof NetworkError ? "network" : "server";
    }
    try {
      const result = await check(answer);
      return result.status === "unchecked" ? { status: "unchecked", cause } : result;
    } catch (e) {
      console.warn("storage key check failed", e);
      return { status: "failed" };
    }
  }

  const account: OpenedAccount = {
    get serverId() {
      return serverId;
    },
    async destroy() {
      // After close the database is the active tab's; its own sign-out deletes it.
      if (closed) return;
      destroyed = true;
      try {
        await storage.erase();
      } catch (e) {
        // A switch that stopped for this sign-out closed the database already;
        // deleting it below is what removes the data.
        console.warn("could not erase the local database before deleting it", e);
      } finally {
        // Read after the erase: a switch that ran before it changed the server.
        const id = serverId;
        forgetPref(env.prefs, id);
        db.close();
        await deleteDatabase(env.idb, `potem-${id}`);
      }
    },
  };
  checks.set(account, check);
  return {
    storage,
    account,
    keyCheck,
    recheck,
    acknowledgeWrongServer() {
      if (!refused || !switched) return;
      refused = null;
      generation += 1;
    },
    close() {
      if (closed) return Promise.resolve();
      // Queued behind every call already made; every later call rejects.
      const done = enqueue("read", async () => db.close());
      closed = true;
      // Pull commits held for an offline key check join the lane behind the close, and reject.
      releasePulls();
      return done;
    },
  };
}

type OpenedWebStorageParts = Omit<OpenedWebStorage, "saved" | "offline">;

async function loaded(parts: OpenedWebStorageParts, db: AccountDb, offline: boolean): Promise<OpenedWebStorage> {
  try {
    return { ...parts, saved: await parts.storage.load(), offline };
  } catch (e) {
    db.close();
    throw e;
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
      const parts = openAccount(env, db, remembered, stored.key, null);
      // load() is queued before the check starts, so it reads what this key sealed.
      const result = loaded(parts, db, true);
      void parts.recheck();
      return result;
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
  return loaded(openAccount(env, db, serverId, next.key, check), db, false);
}
