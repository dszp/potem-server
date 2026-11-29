import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import type { FeedChange } from "../sync/feed.ts";
import type { Mutation } from "../sync/mutation.ts";
import { describeStorageContract } from "../sync/storage.contract.ts";
import type { Commit, StoredMutation } from "../sync/storage.ts";
import { importDataKey } from "./crypt.ts";
import type { Prefs } from "./host.ts";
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
    // potem-a exists but has no key (an earlier start that never finished).
    (await openAccountDb({ idb, subtle: crypto.subtle, random }, "a")).close();
    const env = makeEnv({ idb, prefs: memoryPrefs({ [SERVER_PREF]: "a" }), serverId: async () => "b" });
    const opened = await openWebStorage(env);
    expect(opened.offline).toBe(false);
    expect(env.prefs!.getItem(SERVER_PREF)).toBe("b");
    expect((await inspect(idb, "b", KEY_A)).fingerprintMatches).toBe(true);
    expect((await inspect(idb, "a", KEY_A)).hasKey).toBe(false);
  });

  it("works without prefs: always the online path", async () => {
    const opened = await openWebStorage(makeEnv({ prefs: null }));
    expect(opened.offline).toBe(false);
  });
});

describe("verifyKey", () => {
  async function offlineOpen(dataKey: () => Promise<string | null> = never) {
    const idb = new IDBFactory();
    await seed(idb, "srv-a", KEY_A, { rows: [task("t1")], cursor: "c1", complete: true, putMutations: [unsent("m1")] });
    const prefs = memoryPrefs({ [SERVER_PREF]: "srv-a" });
    const opened = await openWebStorage(makeEnv({ idb, prefs, session: { dataKey } }));
    expect(opened.offline).toBe(true);
    return { idb, prefs, opened };
  }

  it("verifyKey re-keys an offline-opened database when the sign-in changed", async () => {
    const { idb, opened } = await offlineOpen();
    await verifyKey(opened.account, KEY_B);
    const after = await inspect(idb, "srv-a", KEY_B);
    expect(after.fingerprintMatches).toBe(true);
    expect(after.account?.rows).toEqual([]);
    expect(after.account?.outbox.map((m) => m.mutation.id)).toEqual(["m1"]);
    // The page's storage now writes under the new key.
    await opened.storage.commit({ rows: [task("t2")], cursor: "c2" });
    expect((await opened.storage.load()).rows.map((r) => r.id)).toEqual(["t2"]);
    expect((await inspect(idb, "srv-a", KEY_B)).account?.rows.map((r) => r.id)).toEqual(["t2"]);
  });

  it("verifyKey with the same key changes nothing", async () => {
    const { idb, opened } = await offlineOpen();
    await verifyKey(opened.account, KEY_A);
    const after = await inspect(idb, "srv-a", KEY_A);
    expect(after.account?.rows.map((r) => r.id)).toEqual(["t1"]);
    expect(after.account?.cursor).toBe("c1");
  });

  it("an offline open checks the key itself once the session answers", async () => {
    let answer!: (k: string | null) => void;
    const { idb, opened } = await offlineOpen(() => new Promise((r) => (answer = r)));
    answer(KEY_B);
    await opened.account.verified;
    expect((await inspect(idb, "srv-a", KEY_B)).fingerprintMatches).toBe(true);
  });

  it("no write reaches an offline-opened database before its key is checked", async () => {
    const { idb, opened } = await offlineOpen();
    let landed = false;
    const write = opened.storage.commit({ rows: [task("t9")], cursor: "c9", complete: true }).then(() => (landed = true));
    // A read issued after the write waits behind it.
    const read = opened.storage.load();
    await tick();
    await tick();
    expect(landed).toBe(false);
    expect((await inspect(idb, "srv-a", KEY_A)).account?.cursor).toBe("c1");
    await verifyKey(opened.account, KEY_B);
    await write;
    // The write landed after the re-key, under the new key, so the re-key didn't drop it.
    const after = await inspect(idb, "srv-a", KEY_B);
    expect(after.account?.rows.map((r) => r.id)).toEqual(["t9"]);
    expect(after.account?.cursor).toBe("c9");
    expect((await read).rows.map((r) => r.id)).toEqual(["t9"]);
  });

  it("with no network (null), held writes go ahead under the stored key", async () => {
    const { idb, opened } = await offlineOpen(() => Promise.reject(new TypeError("Failed to fetch")));
    await opened.account.verified;
    await opened.storage.commit({ rows: [task("t2")] });
    const after = await inspect(idb, "srv-a", KEY_A);
    expect(after.fingerprintMatches).toBe(true);
    expect(after.account?.rows.map((r) => r.id).sort()).toEqual(["t1", "t2"]);
  });

  it("a key check that fails keeps the old key and ciphertexts and releases held writes", async () => {
    const { idb, opened } = await offlineOpen();
    const write = opened.storage.commit({ putMutations: [unsent("m2")] });
    await expect(verifyKey(opened.account, "not-a-key")).rejects.toThrow();
    await write;
    const after = await inspect(idb, "srv-a", KEY_A);
    expect(after.fingerprintMatches).toBe(true);
    expect(after.account?.outbox.map((m) => m.mutation.id)).toEqual(["m1", "m2"]);
  });
});

describe("destroy (explicit sign-out)", () => {
  it("erases the database after writes already issued, forgets the server id and deletes potem-<id>", async () => {
    const env = makeEnv();
    const opened = await openWebStorage(env);
    // editing's own erase on sign-out goes first; destroy follows it.
    void opened.storage.commit({ rows: [task("t1")], putMutations: [unsent("m1")] });
    const erased = opened.storage.erase();
    await opened.account.destroy();
    await erased;
    expect(env.prefs!.getItem(SERVER_PREF)).toBeNull();
    expect(await databaseNames(env.idb)).toEqual([]);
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
