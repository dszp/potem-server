import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import type { FeedChange } from "../sync/feed.ts";
import type { Mutation } from "../sync/mutation.ts";
import { describeStorageContract } from "../sync/storage.contract.ts";
import type { StoredMutation, SyncStorage } from "../sync/storage.ts";
import { type DataKey, importDataKey } from "./crypt.ts";
import { type AccountDb, isServerId, openAccountDb } from "./idb-storage.ts";

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const KEY_A = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const KEY_B = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
const SERVER = "srv-test-1";

/** A SubtleCrypto whose encrypt rejects once `failAt` calls have been made since the last `reset`. */
function flakySubtle() {
  let calls = 0;
  let failAt = Number.POSITIVE_INFINITY;
  const real = crypto.subtle;
  const subtle = new Proxy(real, {
    get(target, prop) {
      if (prop === "encrypt") {
        return (...args: Parameters<SubtleCrypto["encrypt"]>) => {
          calls += 1;
          if (calls >= failAt) return Promise.reject(new Error("test: encrypt failed"));
          return target.encrypt(...args);
        };
      }
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  return {
    subtle,
    failOnCall(n: number) {
      calls = 0;
      failAt = n;
    },
    heal() {
      failAt = Number.POSITIVE_INFINITY;
    },
  };
}

async function setUp(opts: { idb?: IDBFactory; subtle?: SubtleCrypto } = {}) {
  const idb = opts.idb ?? new IDBFactory();
  const subtle = opts.subtle ?? crypto.subtle;
  const db = await openAccountDb({ idb, subtle, random }, SERVER);
  const k = await importDataKey(crypto.subtle, KEY_A);
  await db.setKey(k);
  return { idb, db, k, storage: db.storage(k.key) };
}

describeStorageContract("idbStorage", async () => (await setUp()).storage);

function task(id: string, title: string, seq = 1): FeedChange {
  return { kind: "task", id, seq, deleted: false, data: { title } } as unknown as FeedChange;
}
function mut(id: string, title = "t"): Mutation {
  return { id, at: "2026-01-01T00:00:00.000Z", op: "task.update", sid: "s1", fields: { title } } as unknown as Mutation;
}
const unsent = (id: string, title?: string): StoredMutation => ({ mutation: mut(id, title), state: "unsent" });
const applied = (id: string, title?: string): StoredMutation => ({ mutation: mut(id, title), state: "applied" });
const ids = (outbox: readonly StoredMutation[]) => outbox.map((m) => m.mutation.id);

/** Every record of every store in the raw database, read without this module. */
async function rawRecords(idb: IDBFactory): Promise<{ store: string; key: IDBValidKey; value: unknown }[]> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = idb.open(`potem-${SERVER}`);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  const names = [...db.objectStoreNames];
  const tx = db.transaction(names, "readonly");
  const out: { store: string; key: IDBValidKey; value: unknown }[] = [];
  await Promise.all(
    names.map(
      (store) =>
        new Promise<void>((resolve, reject) => {
          const r = tx.objectStore(store).openCursor();
          r.onerror = () => reject(r.error);
          r.onsuccess = () => {
            const c = r.result;
            if (!c) return resolve();
            out.push({ store, key: c.key, value: c.value });
            c.continue();
          };
        }),
    ),
  );
  db.close();
  return out;
}

/** Writes one raw record, as something other than this module could. */
async function rawPut(idb: IDBFactory, store: string, key: IDBValidKey, value: unknown): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = idb.open(`potem-${SERVER}`);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction([store], "readwrite");
    tx.objectStore(store).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
  db.close();
}

const latin1 = (bytes: Uint8Array) => String.fromCharCode(...bytes);

describe("idb-storage", () => {
  it("stored values are ciphertext", async () => {
    const SECRET = "zebra-secret";
    const { idb, storage, k } = await setUp();
    await storage.commit({
      rows: [task("t1", `Title ${SECRET}`)],
      cursor: `cursor-${SECRET}`,
      complete: true,
      putMutations: [unsent("m1", `Edit ${SECRET}`)],
    });
    await storage.setMeta("client_id", `client-${SECRET}`);

    const records = await rawRecords(idb);
    const stores = new Set(records.map((r) => r.store));
    expect([...stores].sort()).toEqual(["key", "meta", "outbox", "rows"]);
    for (const { store, key, value } of records) {
      const label = `${store}/${String(key)}`;
      expect(String(key), label).not.toContain(SECRET);
      if (store === "key") {
        const rec = value as { key: CryptoKey; fingerprint: string };
        expect(Object.keys(rec).sort(), label).toEqual(["fingerprint", "key"]);
        expect(rec.key, label).toBeInstanceOf(CryptoKey);
        expect(rec.key.extractable, label).toBe(false);
        expect(rec.fingerprint, label).toBe(k.fingerprint);
        continue;
      }
      const rec = value as { iv: Uint8Array; ct: ArrayBuffer; seq?: number };
      expect(Object.keys(rec).sort(), label).toEqual(store === "outbox" ? ["ct", "iv", "seq"] : ["ct", "iv"]);
      expect(rec.iv, label).toBeInstanceOf(Uint8Array);
      expect(rec.iv.length, label).toBe(12);
      expect(rec.ct, label).toBeInstanceOf(ArrayBuffer);
      expect(latin1(new Uint8Array(rec.ct)), label).not.toContain(SECRET);
      expect(latin1(new Uint8Array(rec.ct)), label).not.toContain("zebra");
    }
    // Each kind of record was actually written, so the loop above checked something.
    expect(records.map((r) => `${r.store}/${String(r.key)}`).sort()).toEqual([
      "key/current",
      "meta/client_id",
      "meta/complete",
      "meta/cursor",
      "meta/key_check",
      "outbox/m1",
      "rows/task:t1",
    ]);
  });

  it("a ciphertext moved to another record's key fails to unseal", async () => {
    const { idb, storage } = await setUp();
    await storage.commit({ rows: [task("t1", "One"), task("t2", "Two")], putMutations: [unsent("m1"), unsent("m2")] });
    await storage.setMeta("client_id", "abc");
    await storage.setMeta("theme", "dark");
    const records = await rawRecords(idb);
    const at = (store: string, key: string) => records.find((r) => r.store === store && r.key === key)!.value;

    // A row's ciphertext put under another row's key.
    await rawPut(idb, "rows", "task:t2", at("rows", "task:t1"));
    await expect(storage.load()).rejects.toThrow();
    await rawPut(idb, "rows", "task:t2", at("rows", "task:t2"));
    expect((await storage.load()).rows).toHaveLength(2);

    // An outbox record under another mutation's id.
    await rawPut(idb, "outbox", "m2", { ...(at("outbox", "m1") as object), seq: (at("outbox", "m2") as { seq: number }).seq });
    await expect(storage.load()).rejects.toThrow();
    await rawPut(idb, "outbox", "m2", at("outbox", "m2"));

    // A meta value under another name.
    await rawPut(idb, "meta", "theme", at("meta", "client_id"));
    await expect(storage.meta("theme")).rejects.toThrow();
    expect(await storage.meta("client_id")).toBe("abc");
  });

  it("a commit whose encryption fails writes nothing", async () => {
    const flaky = flakySubtle();
    const { storage } = await setUp({ subtle: flaky.subtle });
    await storage.commit({ rows: [task("a", "A")], cursor: "c1", putMutations: [unsent("m1")] });
    const before = await storage.load();

    flaky.failOnCall(3);
    await expect(
      storage.commit({
        reset: true,
        rows: [task("b", "B"), task("c", "C")],
        cursor: "c2",
        complete: true,
        putMutations: [unsent("m2")],
        dropMutations: ["m1"],
      }),
    ).rejects.toThrow("test: encrypt failed");
    flaky.heal();

    expect(await storage.load()).toEqual(before);
  });

  it("a setMeta whose encryption fails writes nothing", async () => {
    const flaky = flakySubtle();
    const { storage } = await setUp({ subtle: flaky.subtle });
    await storage.setMeta("client_id", "one");
    flaky.failOnCall(1);
    await expect(storage.setMeta("client_id", "two")).rejects.toThrow("test: encrypt failed");
    flaky.heal();
    expect(await storage.meta("client_id")).toBe("one");
  });

  it("outbox order survives a reopen", async () => {
    const { idb, db, storage } = await setUp();
    await storage.commit({ putMutations: [unsent("m3"), unsent("m1"), unsent("m2")] });
    await storage.commit({ putMutations: [applied("m1")] });
    db.close();

    const again = await openAccountDb({ idb, subtle: crypto.subtle, random }, SERVER);
    const stored = await again.storedKey();
    expect(stored).not.toBeNull();
    const s = again.storage(stored!.key);
    expect((await s.load()).outbox.map((m) => `${m.mutation.id}:${m.state}`)).toEqual(["m3:unsent", "m1:applied", "m2:unsent"]);

    // A put after the reopen goes after everything stored before it.
    await s.commit({ putMutations: [unsent("m0")] });
    expect(ids((await s.load()).outbox)).toEqual(["m3", "m1", "m2", "m0"]);
    // Dropping the newest and putting a new id keeps the order of the rest.
    await s.commit({ dropMutations: ["m0"], putMutations: [unsent("m9")] });
    expect(ids((await s.load()).outbox)).toEqual(["m3", "m1", "m2", "m9"]);
    await s.commit({ putMutations: [unsent("m8"), applied("m3")] });
    expect(ids((await s.load()).outbox)).toEqual(["m3", "m1", "m2", "m9", "m8"]);
    again.close();
  });

  it("isServerId refuses ids outside the pattern", async () => {
    const good = ["a", "abc-123", "A".repeat(64), "0f3c-ABCD"];
    const bad = ["", "A".repeat(65), "a b", "a/b", "a_b", "../x", "a.b", "é", "a\n", "potem-".padEnd(70, "x")];
    for (const id of good) expect(isServerId(id), JSON.stringify(id)).toBe(true);
    for (const id of bad) expect(isServerId(id), JSON.stringify(id)).toBe(false);

    const idb = new IDBFactory();
    for (const id of bad) {
      await expect(openAccountDb({ idb, subtle: crypto.subtle, random }, id), JSON.stringify(id)).rejects.toThrow();
    }
    expect(await idb.databases()).toEqual([]);
  });

  it("closes itself when another connection deletes the database, so the delete isn't blocked", async () => {
    const { idb, db } = await setUp();
    const deleted = new Promise<string>((resolve) => {
      const r = idb.deleteDatabase(`potem-${SERVER}`);
      r.onsuccess = () => resolve("deleted");
      r.onblocked = () => resolve("blocked");
    });
    expect(await deleted).toBe("deleted");
    expect(await idb.databases()).toEqual([]);
    await expect(db.storedKey()).rejects.toThrow();
  });

  it("opens the database named potem-<server_id>", async () => {
    const { idb, db } = await setUp();
    expect((await idb.databases()).map((d) => d.name)).toEqual([`potem-${SERVER}`]);
    db.close();
  });

  it("storedKey is null until setKey, then returns the key and its fingerprint", async () => {
    const idb = new IDBFactory();
    const db = await openAccountDb({ idb, subtle: crypto.subtle, random }, SERVER);
    expect(await db.storedKey()).toBeNull();
    const k = await importDataKey(crypto.subtle, KEY_A);
    await db.setKey(k);
    const stored = await db.storedKey();
    expect(stored?.fingerprint).toBe(k.fingerprint);
    expect(stored?.key.extractable).toBe(false);
    // The stored key opens what the original key sealed.
    await db.storage(k.key).setMeta("client_id", "abc");
    expect(await db.storage(stored!.key).meta("client_id")).toBe("abc");
  });

  it("setKey refuses when a key is already stored", async () => {
    const { db, k } = await setUp();
    const other = await importDataKey(crypto.subtle, KEY_B);
    await expect(db.setKey(other)).rejects.toThrow();
    expect((await db.storedKey())?.fingerprint).toBe(k.fingerprint);
  });

  it("erase deletes the stored key", async () => {
    const { db, storage } = await setUp();
    await storage.erase();
    expect(await db.storedKey()).toBeNull();
  });

  it("erase issued while a commit is still sealing leaves nothing behind", async () => {
    const { idb, storage } = await setUp();
    await storage.commit({ rows: [task("a", "A")], putMutations: [unsent("m1")] });
    const late = storage.commit({ rows: [task("b", "B")], cursor: "c", putMutations: [unsent("m2")] });
    const erasing = storage.erase();
    await Promise.allSettled([late, erasing]);
    await erasing;
    expect(await storage.load()).toEqual({ cursor: null, complete: false, rows: [], outbox: [] });
    expect(await rawRecords(idb)).toEqual([]);
  });

  it("an erase through one storage instance makes every instance's writes reject", async () => {
    const { db, k, storage } = await setUp();
    const other = db.storage(k.key);
    await storage.erase();
    await expect(other.commit({ rows: [task("late", "L")] })).rejects.toThrow();
    await expect(other.setMeta("client_id", "x")).rejects.toThrow();
    await expect(db.setKey(k)).rejects.toThrow();
    await expect(db.rekey(k.key, await importDataKey(crypto.subtle, KEY_B))).rejects.toThrow();
    expect(await other.load()).toEqual({ cursor: null, complete: false, rows: [], outbox: [] });
    expect(await db.storedKey()).toBeNull();
  });

  it("refuses the meta names it keeps the cursor under", async () => {
    const { storage } = await setUp();
    for (const name of ["cursor", "complete", "key_check"]) {
      await expect(storage.setMeta(name, "x"), name).rejects.toThrow();
      await expect(storage.meta(name), name).rejects.toThrow();
    }
  });

  it("load under another key rejects", async () => {
    const { db, storage } = await setUp();
    await storage.commit({ rows: [task("a", "A")] });
    const other = await importDataKey(crypto.subtle, KEY_B);
    await expect(db.storage(other.key).load()).rejects.toThrow();
  });

  it("rekey moves the outbox to the new key and drops rows", async () => {
    const { db, storage, k } = await setUp();
    await storage.commit({
      rows: [task("a", "A"), task("b", "B")],
      cursor: "c1",
      complete: true,
      putMutations: [unsent("m2"), applied("m1"), unsent("m3")],
    });
    await storage.setMeta("client_id", "abc");
    const before = await storage.load();

    const next = await importDataKey(crypto.subtle, KEY_B);
    await db.rekey(k.key, next);

    expect((await db.storedKey())?.fingerprint).toBe(next.fingerprint);
    const moved = db.storage(next.key);
    // The rows are gone, and the cursor and complete flag that described them with them.
    expect(await moved.load()).toEqual({ cursor: null, complete: false, rows: [], outbox: before.outbox });
    expect(await moved.meta("client_id")).toBe("abc");
    // Nothing is left under the old key.
    await expect(db.storage(k.key).meta("client_id")).rejects.toThrow();
    // New puts still go after the moved ones.
    await moved.commit({ putMutations: [unsent("m0")] });
    expect(ids((await moved.load()).outbox)).toEqual(["m2", "m1", "m3", "m0"]);
  });

  it("rekey drops the saved deadlines: they were the earlier sign-in's", async () => {
    const { db, storage, k } = await setUp();
    await storage.setMeta("deadlines", JSON.stringify({ endsAt: 1, idleEnd: 1, idleMs: 1 }));
    await storage.setMeta("client_id", "abc");
    const next = await importDataKey(crypto.subtle, KEY_B);
    await db.rekey(k.key, next);
    const moved = db.storage(next.key);
    expect(await moved.meta("deadlines")).toBeNull();
    expect(await moved.meta("client_id")).toBe("abc");
  });

  describe("a rekey that fails leaves the old key and outbox readable", () => {
    async function seeded(opts: { subtle?: SubtleCrypto } = {}) {
      const s = await setUp(opts);
      await s.storage.commit({ rows: [task("a", "A")], cursor: "c1", complete: true, putMutations: [unsent("m1"), unsent("m2")] });
      await s.storage.setMeta("client_id", "abc");
      return { ...s, before: await s.storage.load() };
    }
    async function expectUntouched(db: AccountDb, k: DataKey, before: Awaited<ReturnType<SyncStorage["load"]>>) {
      expect((await db.storedKey())?.fingerprint).toBe(k.fingerprint);
      const s = db.storage(k.key);
      expect(await s.load()).toEqual(before);
      expect(await s.meta("client_id")).toBe("abc");
    }

    it("when `from` is not the stored key", async () => {
      const { db, k, before } = await seeded();
      const wrong = await importDataKey(crypto.subtle, KEY_B);
      await expect(db.rekey(wrong.key, wrong)).rejects.toThrow();
      await expectUntouched(db, k, before);
    });

    it("when `from` is not the stored key and there is nothing to decrypt", async () => {
      const { db, k } = await setUp();
      const wrong = await importDataKey(crypto.subtle, KEY_B);
      await expect(db.rekey(wrong.key, wrong)).rejects.toThrow();
      expect((await db.storedKey())?.fingerprint).toBe(k.fingerprint);
      // The old key still works, so the next start can try again.
      const next = await importDataKey(crypto.subtle, KEY_B);
      await db.rekey(k.key, next);
      expect((await db.storedKey())?.fingerprint).toBe(next.fingerprint);
    });

    it("when encrypting under the new key fails", async () => {
      const flaky = flakySubtle();
      const { db, k, before } = await seeded({ subtle: flaky.subtle });
      const next = await importDataKey(crypto.subtle, KEY_B);
      flaky.failOnCall(2);
      await expect(db.rekey(k.key, next)).rejects.toThrow("test: encrypt failed");
      flaky.heal();
      await expectUntouched(db, k, before);
    });

    it("when the write itself fails partway", async () => {
      const { db, k, before } = await seeded();
      const next = await importDataKey(crypto.subtle, KEY_B);
      // A fingerprint IndexedDB can't clone fails the key record's put, the
      // transaction's last write, after the rows, outbox and meta were written.
      const unstorable = { key: next.key, fingerprint: (() => "x") as unknown as string };
      await expect(db.rekey(k.key, unstorable)).rejects.toThrow();
      await expectUntouched(db, k, before);
    });
  });
});
