import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import type { FeedChange } from "../sync/feed.ts";
import type { Mutation } from "../sync/mutation.ts";
import { describeStorageContract } from "../sync/storage.contract.ts";
import type { Commit, StoredMutation } from "../sync/storage.ts";
import { importDataKey } from "./crypt.ts";
import { NetworkError, type Prefs } from "./host.ts";
import { openAccountDb } from "./idb-storage.ts";
import { type OpenWebStorageEnv, openWebStorage, verifyKey } from "./open-storage.ts";

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const KEY_A = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const KEY_B = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
const SERVER_PREF = "potem.server_id";

const never = <T,>() => new Promise<T>(() => {});
const tick = () => new Promise<void>((r) => setTimeout(r, 0));

function task(id: string, title = "t"): FeedChange {
  return { kind: "task", id, seq: 1, deleted: false, data: { title } } as unknown as FeedChange;
}
function unsent(id: string): StoredMutation {
  const mutation = { id, at: "2026-01-01T00:00:00.000Z", op: "task.update", sid: "s1", fields: { title: id } } as unknown as Mutation;
  return { mutation, state: "unsent" };
}

function memoryPrefs(initial: Record<string, string> = {}): Prefs & { map: Map<string, string> } {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  };
}

function makeEnv(over: Partial<OpenWebStorageEnv> & { idb?: IDBFactory } = {}): OpenWebStorageEnv & { idb: IDBFactory } {
  return {
    idb: over.idb ?? new IDBFactory(),
    subtle: crypto.subtle,
    random,
    prefs: over.prefs ?? memoryPrefs(),
    session: over.session ?? { dataKey: async () => KEY_A },
    serverId: over.serverId ?? (async () => "srv-a"),
  };
}

/** Writes `commit` into potem-<server> under `dataKey`, as an earlier page would have. */
async function seed(idb: IDBFactory, server: string, dataKey: string, commit: Commit = {}): Promise<void> {
  const db = await openAccountDb({ idb, subtle: crypto.subtle, random }, server);
  const k = await importDataKey(crypto.subtle, dataKey);
  await db.setKey(k);
  await db.storage(k.key).commit(commit);
  db.close();
}

/** What potem-<server> holds: the stored key's fingerprint and, under `dataKey`, its contents. */
async function inspect(idb: IDBFactory, server: string, dataKey: string) {
  const db = await openAccountDb({ idb, subtle: crypto.subtle, random }, server);
  try {
    const k = await importDataKey(crypto.subtle, dataKey);
    const stored = await db.storedKey();
    const fingerprintMatches = stored?.fingerprint === k.fingerprint;
    const account = stored && fingerprintMatches ? await db.storage(k.key).load() : null;
    return { hasKey: stored !== null, fingerprintMatches, account };
  } finally {
    db.close();
  }
}

async function databaseNames(idb: IDBFactory): Promise<string[]> {
  return (await idb.databases()).map((d) => d.name!).sort();
}

describeStorageContract("openWebStorage", async () => (await openWebStorage(makeEnv())).storage);

describe("openWebStorage", () => {
  it("case 1: a remembered server id with a stored key opens at once, offline, without waiting for the network", async () => {
    const idb = new IDBFactory();
    await seed(idb, "srv-a", KEY_A, { rows: [task("t1")], cursor: "c1", complete: true, putMutations: [unsent("m1")] });
    const dataKey = vi.fn(never<string | null>);
    const serverId = vi.fn(never<string | null>);
    const opened = await openWebStorage(
      makeEnv({ idb, prefs: memoryPrefs({ [SERVER_PREF]: "srv-a" }), session: { dataKey }, serverId }),
    );
    expect(opened.offline).toBe(true);
    expect(opened.saved.cursor).toBe("c1");
    expect(opened.saved.complete).toBe(true);
    expect(opened.saved.rows.map((r) => r.id)).toEqual(["t1"]);
    expect(opened.saved.outbox.map((m) => m.mutation.id)).toEqual(["m1"]);
    expect(serverId).not.toHaveBeenCalled();
  });

  it("case 2: online, first time: opens potem-<server_id>, stores the key and remembers the id", async () => {
    const env = makeEnv();
    const opened = await openWebStorage(env);
    expect(opened.offline).toBe(false);
    expect(opened.saved).toEqual({ cursor: null, complete: false, rows: [], outbox: [] });
    expect(env.prefs!.getItem(SERVER_PREF)).toBe("srv-a");
    await opened.storage.commit({ rows: [task("t1")] });
    const after = await inspect(env.idb, "srv-a", KEY_A);
    expect(after.fingerprintMatches).toBe(true);
    expect(after.account?.rows.map((r) => r.id)).toEqual(["t1"]);
  });

  it("online with the stored key unchanged keeps the saved rows", async () => {
    const idb = new IDBFactory();
    await seed(idb, "srv-a", KEY_A, { rows: [task("t1")], cursor: "c1", complete: true });
    const opened = await openWebStorage(makeEnv({ idb }));
    expect(opened.offline).toBe(false);
    expect(opened.saved.rows.map((r) => r.id)).toEqual(["t1"]);
    expect(opened.saved.cursor).toBe("c1");
  });

  it("case 3: online with a different stored key and unsent mutations: re-keys and keeps them", async () => {
    const idb = new IDBFactory();
    await seed(idb, "srv-a", KEY_A, { rows: [task("t1")], cursor: "c1", complete: true, putMutations: [unsent("m1")] });
    const opened = await openWebStorage(makeEnv({ idb, session: { dataKey: async () => KEY_B } }));
    expect(opened.offline).toBe(false);
    expect(opened.saved.rows).toEqual([]);
    expect(opened.saved.cursor).toBeNull();
    expect(opened.saved.complete).toBe(false);
    expect(opened.saved.outbox.map((m) => m.mutation.id)).toEqual(["m1"]);
    const after = await inspect(idb, "srv-a", KEY_B);
    expect(after.fingerprintMatches).toBe(true);
    expect(after.account?.outbox.map((m) => m.mutation.id)).toEqual(["m1"]);
  });

  it("case 3: online with a different stored key and an empty outbox: replaces the key and drops the rows", async () => {
    const idb = new IDBFactory();
    await seed(idb, "srv-a", KEY_A, { rows: [task("t1")], cursor: "c1", complete: true });
    const opened = await openWebStorage(makeEnv({ idb, session: { dataKey: async () => KEY_B } }));
    expect(opened.saved).toEqual({ cursor: null, complete: false, rows: [], outbox: [] });
    const after = await inspect(idb, "srv-a", KEY_B);
    expect(after.fingerprintMatches).toBe(true);
    expect(after.account?.rows).toEqual([]);
  });

  it("case 4: no stored key and no network: rejects", async () => {
    const env = makeEnv({ session: { dataKey: () => Promise.reject(new TypeError("Failed to fetch")) } });
    await expect(openWebStorage(env)).rejects.toThrow("Failed to fetch");
    expect(env.prefs!.getItem(SERVER_PREF)).toBeNull();
  });

  it("case 4: a remembered server id whose database has no key, and no network: rejects", async () => {
    const idb = new IDBFactory();
    (await openAccountDb({ idb, subtle: crypto.subtle, random }, "srv-a")).close();
    const env = makeEnv({
      idb,
      prefs: memoryPrefs({ [SERVER_PREF]: "srv-a" }),
      session: { dataKey: () => Promise.reject(new TypeError("Failed to fetch")) },
    });
    await expect(openWebStorage(env)).rejects.toThrow("Failed to fetch");
  });

  it("rejects when the session is signed out, without asking for the server id", async () => {
    const serverId = vi.fn(async () => "srv-a");
    await expect(openWebStorage(makeEnv({ session: { dataKey: async () => null }, serverId }))).rejects.toThrow();
    expect(serverId).not.toHaveBeenCalled();
  });

  it("case 5: an invalid server_id rejects and remembers nothing", async () => {
    for (const bad of ["bad id!", "", null]) {
      const env = makeEnv({ serverId: async () => bad });
      await expect(openWebStorage(env), String(bad)).rejects.toThrow();
      expect(env.prefs!.getItem(SERVER_PREF), String(bad)).toBeNull();
      expect(await databaseNames(env.idb), String(bad)).toEqual([]);
    }
  });

  it("an invalid remembered server id is ignored and the online path runs", async () => {
    const env = makeEnv({ prefs: memoryPrefs({ [SERVER_PREF]: "../x" }) });
    const opened = await openWebStorage(env);
    expect(opened.offline).toBe(false);
    expect(env.prefs!.getItem(SERVER_PREF)).toBe("srv-a");
  });

  it("a remembered server id is not trusted for a different server: sync/info's id wins", async () => {
    const idb = new IDBFactory();
    await seed(idb, "a", KEY_A, { rows: [task("t1")], cursor: "c1", complete: true, putMutations: [unsent("m1")] });
    const prefs = memoryPrefs({ [SERVER_PREF]: "a" });
    const opened = await openWebStorage(
      makeEnv({ idb, prefs, session: { dataKey: async () => KEY_B }, serverId: async () => "b" }),
    );
    expect(opened.offline).toBe(true);
    expect(await opened.keyCheck).toEqual({ status: "wrong_server", from: "a", to: "b", unsent: 1, switched: true });
    // potem-a was never re-keyed under b's key: it is gone, with its edits.
    expect(await databaseNames(idb)).toEqual(["potem-b"]);
    expect(prefs.getItem(SERVER_PREF)).toBe("b");
    expect(opened.account.serverId).toBe("b");
    const b = await inspect(idb, "b", KEY_B);
    expect(b.fingerprintMatches).toBe(true);
    expect(b.account).toEqual({ cursor: null, complete: false, rows: [], outbox: [] });
    // Once the page has acknowledged the switch, the storage writes to potem-b.
    opened.acknowledgeWrongServer();
    await opened.storage.commit({ rows: [task("t2")], cursor: "c2" });
    expect((await inspect(idb, "b", KEY_B)).account?.rows.map((r) => r.id)).toEqual(["t2"]);
  });

  it("a later verifyKey with a different server destroys the old database, reports its unsent edits and opens the new one", async () => {
    const idb = new IDBFactory();
    await seed(idb, "a", KEY_A, { rows: [task("t1")], putMutations: [unsent("m1")] });
    const prefs = memoryPrefs({ [SERVER_PREF]: "a" });
    // Offline at start: the background check gets no answer.
    const opened = await openWebStorage(
      makeEnv({ idb, prefs, session: { dataKey: () => Promise.reject(new TypeError("Failed to fetch")) } }),
    );
    let settled = false;
    void opened.keyCheck.then(() => (settled = true));
    await tick();
    expect(settled).toBe(false);
    // Online later.
    const result = await verifyKey(opened.account, { dataKey: KEY_B, serverId: "b" });
    expect(result).toEqual({ status: "wrong_server", from: "a", to: "b", unsent: 1, switched: true });
    expect(await opened.keyCheck).toEqual(result);
    expect(await databaseNames(idb)).toEqual(["potem-b"]);
    expect(prefs.getItem(SERVER_PREF)).toBe("b");
    expect((await inspect(idb, "b", KEY_B)).fingerprintMatches).toBe(true);
  });

  it("no write issued before the page acknowledges a server switch lands anywhere", async () => {
    const idb = new IDBFactory();
    await seed(idb, "a", KEY_A, { putMutations: [unsent("m1")] });
    const opened = await openWebStorage(makeEnv({ idb, prefs: memoryPrefs({ [SERVER_PREF]: "a" }), session: { dataKey: never } }));
    const put = (id: string) => opened.storage.commit({ putMutations: [unsent(id)] });
    const writes: Promise<unknown>[] = [];
    const check = verifyKey(opened.account, { dataKey: KEY_B, serverId: "b" });
    writes.push(put("p0"));
    // Spread over the check and the switch: erase, delete, open, setKey.
    for (let i = 1; i <= 6; i++) {
      await tick();
      writes.push(put(`p${i}`), opened.storage.setMeta("client_id", `c${i}`));
    }
    expect((await check).status).toBe("wrong_server");
    // After the switch, before the acknowledgement.
    writes.push(put("p7"), opened.storage.commit({ rows: [task("t7")], cursor: "c7" }));
    const results = await Promise.allSettled(writes);
    results.forEach((r, i) => expect(r.status, `write ${i}`).toBe("rejected"));
    expect(await opened.storage.meta("client_id")).toBeNull();
    // Issued before the acknowledgement, reaching the AccountDb after it.
    const late = put("p9");
    opened.acknowledgeWrongServer();
    await expect(late).rejects.toThrow("before the server changed");
    await put("p8");
    const b = await inspect(idb, "b", KEY_B);
    expect(b.account?.outbox.map((m) => m.mutation.id)).toEqual(["p8"]);
    expect(b.account?.rows).toEqual([]);
  });

  it("acknowledgeWrongServer does nothing when there was no server switch", async () => {
    const env = makeEnv();
    const opened = await openWebStorage(env);
    const before = opened.storage.commit({ putMutations: [unsent("m1")] });
    opened.acknowledgeWrongServer();
    await before;
    expect((await inspect(env.idb, "srv-a", KEY_A)).account?.outbox.map((m) => m.mutation.id)).toEqual(["m1"]);
  });

  it("probing a remembered server id creates no database when there is none", async () => {
    const env = makeEnv({ prefs: memoryPrefs({ [SERVER_PREF]: "ghost" }) });
    await openWebStorage(env);
    expect(await databaseNames(env.idb)).toEqual(["potem-srv-a"]);
  });

  it("a remembered database without a key is deleted and the online path runs", async () => {
    const idb = new IDBFactory();
    (await openAccountDb({ idb, subtle: crypto.subtle, random }, "old")).close();
    const opened = await openWebStorage(makeEnv({ idb, prefs: memoryPrefs({ [SERVER_PREF]: "old" }) }));
    expect(opened.offline).toBe(false);
    expect(await databaseNames(idb)).toEqual(["potem-srv-a"]);
  });

  it("works without prefs: always the online path", async () => {
    const opened = await openWebStorage(makeEnv({ prefs: null }));
    expect(opened.offline).toBe(false);
  });
});

describe("verifyKey", () => {
  const SAME = "srv-a";
  async function offlineOpen(dataKey: () => Promise<string | null> = never) {
    const idb = new IDBFactory();
    await seed(idb, SAME, KEY_A, { rows: [task("t1")], cursor: "c1", complete: true, putMutations: [unsent("m1")] });
    const prefs = memoryPrefs({ [SERVER_PREF]: SAME });
    const opened = await openWebStorage(makeEnv({ idb, prefs, session: { dataKey } }));
    expect(opened.offline).toBe(true);
    return { idb, prefs, opened };
  }
  const answer = (dataKey: string | null) => ({ dataKey, serverId: SAME });

  it("verifyKey re-keys an offline-opened database when the sign-in changed", async () => {
    const { idb, opened } = await offlineOpen();
    expect(await verifyKey(opened.account, answer(KEY_B))).toEqual({ status: "rekeyed" });
    const after = await inspect(idb, SAME, KEY_B);
    expect(after.fingerprintMatches).toBe(true);
    expect(after.account?.rows).toEqual([]);
    expect(after.account?.outbox.map((m) => m.mutation.id)).toEqual(["m1"]);
    // The page's storage now writes under the new key.
    await opened.storage.commit({ rows: [task("t2")], cursor: "c2" });
    expect((await opened.storage.load()).rows.map((r) => r.id)).toEqual(["t2"]);
    expect((await inspect(idb, SAME, KEY_B)).account?.rows.map((r) => r.id)).toEqual(["t2"]);
  });

  it("verifyKey with the same key changes nothing", async () => {
    const { idb, opened } = await offlineOpen();
    expect(await verifyKey(opened.account, answer(KEY_A))).toEqual({ status: "same" });
    const after = await inspect(idb, SAME, KEY_A);
    expect(after.account?.rows.map((r) => r.id)).toEqual(["t1"]);
    expect(after.account?.cursor).toBe("c1");
  });

  it("verifyKey does nothing once it has checked an answer", async () => {
    const { idb, opened } = await offlineOpen();
    await verifyKey(opened.account, answer(KEY_B));
    expect(await verifyKey(opened.account, answer(KEY_A))).toEqual({ status: "rekeyed" });
    expect((await inspect(idb, SAME, KEY_B)).fingerprintMatches).toBe(true);
  });

  it("verifyKey after an online open does nothing", async () => {
    const env = makeEnv();
    const opened = await openWebStorage(env);
    expect(await opened.keyCheck).toEqual({ status: "same" });
    expect(await verifyKey(opened.account, { dataKey: KEY_B, serverId: "srv-a" })).toEqual({ status: "same" });
    expect((await inspect(env.idb, "srv-a", KEY_A)).fingerprintMatches).toBe(true);
  });

  it("a recheck that the server answered badly is unchecked with cause server", async () => {
    const { opened } = await offlineOpen(() => Promise.reject(new Error("session check failed: 503")));
    expect(await opened.recheck()).toEqual({ status: "unchecked", cause: "server" });
  });

  it("an offline open checks the key itself once the session and /sync/info answer", async () => {
    let reply!: (k: string | null) => void;
    const { idb, opened } = await offlineOpen(() => new Promise((r) => (reply = r)));
    reply(KEY_B);
    expect(await opened.keyCheck).toEqual({ status: "rekeyed" });
    expect((await inspect(idb, SAME, KEY_B)).fingerprintMatches).toBe(true);
  });

  it("recheck() after an offline start settles keyCheck once the network answers", async () => {
    let online = false;
    const { idb, opened } = await offlineOpen(() =>
      online ? Promise.resolve(KEY_B) : Promise.reject(new NetworkError(new TypeError("Failed to fetch"))),
    );
    expect(await opened.recheck()).toEqual({ status: "unchecked", cause: "network" });
    let settled = false;
    void opened.keyCheck.then(() => (settled = true));
    await tick();
    expect(settled).toBe(false);
    online = true;
    expect(await opened.recheck()).toEqual({ status: "rekeyed" });
    expect(await opened.keyCheck).toEqual({ status: "rekeyed" });
    expect((await inspect(idb, SAME, KEY_B)).fingerprintMatches).toBe(true);
    // Settled: a later recheck returns the same result.
    expect(await opened.recheck()).toEqual({ status: "rekeyed" });
  });

  it("a key check that rejects settles keyCheck with the failure instead of leaving it pending", async () => {
    const { opened } = await offlineOpen(async () => "not-a-key");
    expect(await opened.keyCheck).toEqual({ status: "failed" });
    expect(await opened.recheck()).toEqual({ status: "failed" });
  });

  it("no pull commit reaches an offline-opened database before its key is checked", async () => {
    const { idb, opened } = await offlineOpen();
    let landed = false;
    const write = opened.storage.commit({ rows: [task("t9")], cursor: "c9", complete: true }).then(() => (landed = true));
    await tick();
    await tick();
    expect(landed).toBe(false);
    expect((await inspect(idb, SAME, KEY_A)).account?.cursor).toBe("c1");
    await verifyKey(opened.account, answer(KEY_B));
    await write;
    // The commit landed after the re-key, under the new key, so the re-key didn't drop it.
    const after = await inspect(idb, SAME, KEY_B);
    expect(after.account?.rows.map((r) => r.id)).toEqual(["t9"]);
    expect(after.account?.cursor).toBe("c9");
  });

  it("an outbox put made during a slow key check reaches the database before the check settles", async () => {
    const { idb, opened } = await offlineOpen();
    await opened.storage.commit({ putMutations: [unsent("m2")] });
    await opened.storage.setMeta("client_id", "c-1");
    const before = await inspect(idb, SAME, KEY_A);
    expect(before.account?.outbox.map((m) => m.mutation.id)).toEqual(["m1", "m2"]);
    // The re-key then carries it to the new key.
    await verifyKey(opened.account, answer(KEY_B));
    expect((await inspect(idb, SAME, KEY_B)).account?.outbox.map((m) => m.mutation.id)).toEqual(["m1", "m2"]);
    expect(await opened.storage.meta("client_id")).toBe("c-1");
  });

  it("with no network, held pull commits go ahead under the stored key and keyCheck waits for a real answer", async () => {
    const { idb, opened } = await offlineOpen(() => Promise.reject(new TypeError("Failed to fetch")));
    let settled = false;
    void opened.keyCheck.then(() => (settled = true));
    await opened.storage.commit({ rows: [task("t2")] });
    const after = await inspect(idb, SAME, KEY_A);
    expect(after.fingerprintMatches).toBe(true);
    expect(after.account?.rows.map((r) => r.id).sort()).toEqual(["t1", "t2"]);
    expect(settled).toBe(false);
    expect(await verifyKey(opened.account, answer(KEY_A))).toEqual({ status: "same" });
    expect(await opened.keyCheck).toEqual({ status: "same" });
  });

  it("a key check that fails keeps the old key and ciphertexts and releases held commits", async () => {
    const { idb, opened } = await offlineOpen();
    const pull = opened.storage.commit({ rows: [task("t2")] });
    await expect(verifyKey(opened.account, answer("not-a-key"))).rejects.toThrow();
    await pull;
    const after = await inspect(idb, SAME, KEY_A);
    expect(after.fingerprintMatches).toBe(true);
    expect(after.account?.outbox.map((m) => m.mutation.id)).toEqual(["m1"]);
    expect(after.account?.rows.map((r) => r.id).sort()).toEqual(["t1", "t2"]);
  });
});

describe("server switch edge cases", () => {
  it("a sign-out during a slow /sync/info leaves no new database and no remembered server", async () => {
    const idb = new IDBFactory();
    await seed(idb, "a", KEY_A, { putMutations: [unsent("m1")] });
    const prefs = memoryPrefs({ [SERVER_PREF]: "a" });
    let answerServer!: (id: string) => void;
    const opened = await openWebStorage(
      makeEnv({
        idb,
        prefs,
        session: { dataKey: async () => KEY_B },
        serverId: () => new Promise((r) => (answerServer = r)),
      }),
    );
    await tick();
    await opened.account.destroy();
    answerServer("b");
    const result = await opened.keyCheck;
    expect(result).toMatchObject({ status: "wrong_server", switched: false });
    expect(await databaseNames(idb)).toEqual([]);
    expect(prefs.getItem(SERVER_PREF)).toBeNull();
  });

  it("a delete blocked by another connection still completes the switch", async () => {
    const idb = new IDBFactory();
    await seed(idb, "a", KEY_A, { putMutations: [unsent("m1")] });
    // A connection that never closes on versionchange (an old page).
    const stuck = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = idb.open("potem-a");
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const prefs = memoryPrefs({ [SERVER_PREF]: "a" });
      const opened = await openWebStorage(
        makeEnv({ idb, prefs, session: { dataKey: async () => KEY_B }, serverId: async () => "b" }),
      );
      expect(await opened.keyCheck).toMatchObject({ status: "wrong_server", switched: true });
      expect(prefs.getItem(SERVER_PREF)).toBe("b");
      opened.acknowledgeWrongServer();
      await opened.storage.commit({ putMutations: [unsent("p1")] });
      expect((await inspect(idb, "b", KEY_B)).account?.outbox.map((m) => m.mutation.id)).toEqual(["p1"]);
      // What the blocked delete leaves until it finishes is empty: no key record, no rows, no outbox.
      expect(await recordCounts(stuck)).toEqual({ key: 0, meta: 0, outbox: 0, rows: 0 });
    } finally {
      stuck.close();
      warn.mockRestore();
    }
  });

  it("an erase that fails and a delete that is blocked keep the old server, and a later destroy removes it", async () => {
    const idb = new IDBFactory();
    await seed(idb, "a", KEY_A, { rows: [task("t1")], putMutations: [unsent("m1")] });
    const prefs = memoryPrefs({ [SERVER_PREF]: "a" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let stuck: IDBDatabase | null = null;
    try {
      const opened = await openWebStorage(makeEnv({ idb, prefs, session: { dataKey: never } }));
      // Another page upgrades potem-a: the page's connection closes on
      // versionchange, so its erase fails, and the other page's connection,
      // which never closes, blocks the delete.
      stuck = await new Promise<IDBDatabase>((resolve, reject) => {
        const r = idb.open("potem-a", 1000);
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      });
      const result = await verifyKey(opened.account, { dataKey: KEY_B, serverId: "b" });
      expect(result).toMatchObject({ status: "wrong_server", from: "a", to: "b", switched: false });
      expect(opened.account.serverId).toBe("a");
      expect(prefs.getItem(SERVER_PREF)).toBe("a");
      expect(await databaseNames(idb)).toEqual(["potem-a"]);
      expect(await recordCounts(stuck)).toMatchObject({ key: 1, rows: 1, outbox: 1 });
      opened.acknowledgeWrongServer();
      await expect(opened.storage.commit({ putMutations: [unsent("p1")] })).rejects.toThrow(/another server/);
      stuck.close();
      stuck = null;
      await opened.account.destroy();
      expect(prefs.getItem(SERVER_PREF)).toBeNull();
      expect(await databaseNames(idb)).toEqual([]);
    } finally {
      stuck?.close();
      warn.mockRestore();
    }
  });

  it("a sign-out before the new database is opened never creates potem-b", async () => {
    const idb = new IDBFactory();
    await seed(idb, "a", KEY_A, { putMutations: [unsent("m1")] });
    const prefs = memoryPrefs({ [SERVER_PREF]: "a" });
    const opens = recordOpens(idb);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const opened = await openWebStorage(makeEnv({ idb, prefs, session: { dataKey: never } }));
      await opened.account.destroy();
      const result = await verifyKey(opened.account, { dataKey: KEY_B, serverId: "b" });
      expect(result).toMatchObject({ status: "wrong_server", switched: false });
      expect(opens).not.toContain("potem-b");
      expect(await databaseNames(idb)).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it("a sign-out while the new database opens deletes potem-b and never remembers b", async () => {
    const idb = new IDBFactory();
    await seed(idb, "a", KEY_A, { putMutations: [unsent("m1")] });
    const prefs = memoryPrefs({ [SERVER_PREF]: "a" });
    const written: string[] = [];
    const setItem = prefs.setItem;
    prefs.setItem = (k, v) => {
      written.push(v);
      setItem(k, v);
    };
    const opened = await openWebStorage(makeEnv({ idb, prefs, session: { dataKey: never } }));
    // Signs out when potem-b's open is requested: after the switch's first guard.
    let destroyed: Promise<void> | null = null;
    const realOpen = idb.open.bind(idb);
    idb.open = ((name: string, version?: number) => {
      if (name === "potem-b" && !destroyed) destroyed = opened.account.destroy();
      return realOpen(name, version);
    }) as typeof idb.open;
    const result = await verifyKey(opened.account, { dataKey: KEY_B, serverId: "b" });
    expect(destroyed).not.toBeNull();
    await destroyed;
    expect(result).toMatchObject({ status: "wrong_server", switched: false });
    expect(written).not.toContain("b");
    expect(prefs.getItem(SERVER_PREF)).toBeNull();
    expect(await databaseNames(idb)).toEqual([]);
  });
});

/** How many records each store of an open potem-* connection holds. */
async function recordCounts(db: IDBDatabase): Promise<Record<string, number>> {
  const names = [...db.objectStoreNames];
  const tx = db.transaction(names, "readonly");
  const counts = await Promise.all(
    names.map(
      (n) =>
        new Promise<[string, number]>((resolve, reject) => {
          const r = tx.objectStore(n).count();
          r.onsuccess = () => resolve([n, r.result]);
          r.onerror = () => reject(r.error);
        }),
    ),
  );
  return Object.fromEntries(counts);
}

/** Records the name of every database opened through `idb` from now on. */
function recordOpens(idb: IDBFactory): string[] {
  const opens: string[] = [];
  const realOpen = idb.open.bind(idb);
  idb.open = ((name: string, version?: number) => {
    opens.push(name);
    return realOpen(name, version);
  }) as typeof idb.open;
  return opens;
}

describe("destroy (explicit sign-out)", () => {
  it("erases the database after writes already issued, forgets the server id and deletes potem-<id>", async () => {
    const env = makeEnv();
    const opened = await openWebStorage(env);
    // editing's own erase on sign-out goes first; destroy follows it.
    const order: string[] = [];
    const committed = opened.storage.commit({ rows: [task("t1")], putMutations: [unsent("m1")] }).then(() => order.push("commit"));
    const erased = opened.storage.erase().then(() => order.push("erase"));
    await opened.account.destroy();
    await Promise.all([committed, erased]);
    expect(order).toEqual(["commit", "erase"]);
    expect(env.prefs!.getItem(SERVER_PREF)).toBeNull();
    expect(await databaseNames(env.idb)).toEqual([]);
  });

  it("during a server switch forgets the new server's id and deletes its database", async () => {
    const idb = new IDBFactory();
    await seed(idb, "a", KEY_A, { putMutations: [unsent("m1")] });
    const prefs = memoryPrefs({ [SERVER_PREF]: "a" });
    const opened = await openWebStorage(makeEnv({ idb, prefs, session: { dataKey: never } }));
    const check = verifyKey(opened.account, { dataKey: KEY_B, serverId: "b" });
    await tick();
    const destroyed = opened.account.destroy();
    await check;
    await destroyed;
    expect(prefs.getItem(SERVER_PREF)).toBeNull();
    expect(await databaseNames(idb)).toEqual([]);
  });

  it("succeeds while writes are refused after a server switch", async () => {
    const idb = new IDBFactory();
    await seed(idb, "a", KEY_A);
    const prefs = memoryPrefs({ [SERVER_PREF]: "a" });
    const opened = await openWebStorage(makeEnv({ idb, prefs, session: { dataKey: never } }));
    await verifyKey(opened.account, { dataKey: KEY_B, serverId: "b" });
    // editing's own erase on sign-out, then destroy, both before any acknowledgement.
    await expect(opened.storage.erase()).resolves.toBeUndefined();
    await expect(opened.account.destroy()).resolves.toBeUndefined();
    expect(prefs.getItem(SERVER_PREF)).toBeNull();
    expect(await databaseNames(idb)).toEqual([]);
  });

  it("leaves another server's remembered id alone", async () => {
    const prefs = memoryPrefs();
    const env = makeEnv({ prefs });
    const opened = await openWebStorage(env);
    prefs.setItem(SERVER_PREF, "other");
    await opened.account.destroy();
    expect(prefs.getItem(SERVER_PREF)).toBe("other");
  });
});

describe("close (another tab takes over)", () => {
  it("closes after the calls already made, keeps what they wrote, and refuses later calls", async () => {
    const idb = new IDBFactory();
    const opened = await openWebStorage(makeEnv({ idb }));
    const write = opened.storage.commit({ putMutations: [unsent("m1")] });
    const closed = opened.close();
    await expect(write).resolves.toBeUndefined();
    await closed;
    await expect(opened.storage.load()).rejects.toThrow();
    await expect(opened.storage.commit({ cursor: "c" })).rejects.toThrow();
    const after = await inspect(idb, "srv-a", KEY_A);
    expect(after.account?.outbox.map((m) => m.mutation.id)).toEqual(["m1"]);
  });

  it("a destroy after close leaves the database to the tab that has it now", async () => {
    const idb = new IDBFactory();
    const prefs = memoryPrefs();
    const opened = await openWebStorage(makeEnv({ idb, prefs }));
    await opened.storage.commit({ putMutations: [unsent("m1")] });
    await opened.close();
    await opened.account.destroy();
    expect(prefs.getItem(SERVER_PREF)).toBe("srv-a");
    expect(await databaseNames(idb)).toEqual(["potem-srv-a"]);
    expect((await inspect(idb, "srv-a", KEY_A)).account?.outbox).toHaveLength(1);
  });

  it("a key check after close touches no database: no switch, no delete", async () => {
    const idb = new IDBFactory();
    await seed(idb, "a", KEY_A);
    const prefs = memoryPrefs({ [SERVER_PREF]: "a" });
    const opened = await openWebStorage(makeEnv({ idb, prefs, session: { dataKey: never } }));
    await opened.close();
    expect((await verifyKey(opened.account, { dataKey: KEY_B, serverId: "b" })).status).toBe("unchecked");
    expect(await databaseNames(idb)).toEqual(["potem-a"]);
    expect(prefs.getItem(SERVER_PREF)).toBe("a");
  });
});
