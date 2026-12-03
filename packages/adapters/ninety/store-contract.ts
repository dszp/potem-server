// The behaviour every AdapterStore must have, as a suite each host's store
// runs (the in-memory one here, the Durable Object and node:sqlite ones in
// their hosts). `dump` returns everything the store has written to its
// backing storage, as text, so the suite can check that no secret is there in
// clear.

import { describe, expect, it } from "vitest";
import { StaleSettings, type AdapterStore, type Snapshot } from "./ports";
import { DEFAULT_SETTINGS } from "./settings";

export interface StoreUnderTest {
  store: AdapterStore;
  dump(): Promise<string>;
}

const SECRET = "test-token-not-real-4f1c9e";

function snapshot(id: string, counter = 0): Snapshot {
  const hashes = { title: "t", body: "b", due: "d", completed: "c", comments: "m" };
  return {
    id,
    kind: "todo",
    task_sid: "33333333-3333-4333-8333-333333333333",
    list_sid: "11111111-1111-4111-8111-111111111111",
    ninety: hashes,
    potem: { ...hashes },
    baseline_ms: {},
    counter,
    state: "live",
  };
}

export function storeContract(name: string, make: () => Promise<StoreUnderTest>): void {
  describe(`${name} store contract`, () => {
    it("starts with the default settings at rev 0", async () => {
      const { store } = await make();
      expect(await store.getSettings()).toEqual({ settings: DEFAULT_SETTINGS, rev: 0 });
    });

    it("saves settings at the current rev and moves the rev on", async () => {
      const { store } = await make();
      const next = { ...DEFAULT_SETTINGS, poll_minutes: 15 };
      expect(await store.putSettings(next, 0)).toBe(1);
      expect(await store.getSettings()).toEqual({ settings: next, rev: 1 });
    });

    it("refuses settings at another rev with StaleSettings and keeps the stored ones", async () => {
      const { store } = await make();
      await store.putSettings({ ...DEFAULT_SETTINGS, poll_minutes: 15 }, 0);
      await expect(store.putSettings({ ...DEFAULT_SETTINGS, poll_minutes: 30 }, 0)).rejects.toBeInstanceOf(StaleSettings);
      await expect(store.putSettings(DEFAULT_SETTINGS, 2)).rejects.toBeInstanceOf(StaleSettings);
      expect(await store.getSettings()).toEqual({ settings: { ...DEFAULT_SETTINGS, poll_minutes: 15 }, rev: 1 });
    });

    it("hands out copies, so a caller's edit doesn't change the store", async () => {
      const { store } = await make();
      const { settings } = await store.getSettings();
      settings.poll_minutes = 99;
      settings.teams["aaaaaaaaaaaaaaaaaaaaaaa1"] = { todos: null, rocks: null, milestones: "off" };
      expect((await store.getSettings()).settings).toEqual(DEFAULT_SETTINGS);
      const s = snapshot("todo-1");
      await store.putSnapshot(s);
      s.counter = 9;
      (await store.snapshot("todo-1"))!.potem.title = "changed";
      expect(await store.snapshot("todo-1")).toEqual(snapshot("todo-1"));
    });

    it("stores, replaces and deletes each secret", async () => {
      const { store } = await make();
      expect(await store.getSecret("token")).toBeNull();
      await store.putSecret("token", SECRET);
      await store.putSecret("credential", "pad_made-up-credential");
      expect(await store.getSecret("token")).toBe(SECRET);
      expect(await store.getSecret("credential")).toBe("pad_made-up-credential");
      expect(await store.getSecret("private_key")).toBeNull();
      await store.putSecret("token", "replacement-not-real");
      expect(await store.getSecret("token")).toBe("replacement-not-real");
      await store.deleteSecret("token");
      expect(await store.getSecret("token")).toBeNull();
      expect(await store.getSecret("credential")).toBe("pad_made-up-credential");
    });

    it("never holds a secret in clear", async () => {
      const { store, dump } = await make();
      const before = await dump();
      await store.putSecret("token", SECRET);
      await store.putSecret("private_key", `{"kty":"EC","d":"${SECRET}-d"}`);
      const after = await dump();
      expect(after).not.toBe(before); // the secrets were written somewhere
      expect(after).not.toContain(SECRET);
      expect(after).not.toContain(btoa(SECRET));
    });

    it("keeps snapshots by id", async () => {
      const { store } = await make();
      expect(await store.snapshot("todo-1")).toBeNull();
      await store.putSnapshot(snapshot("todo-1"));
      await store.putSnapshot(snapshot("rock-2"));
      await store.putSnapshot(snapshot("todo-1", 3));
      expect(await store.snapshot("todo-1")).toEqual(snapshot("todo-1", 3));
      expect((await store.snapshots()).map((s) => s.id).sort()).toEqual(["rock-2", "todo-1"]);
      await store.deleteSnapshot("rock-2");
      await store.deleteSnapshot("missing");
      expect((await store.snapshots()).map((s) => s.id)).toEqual(["todo-1"]);
    });

    it("keeps meta values by key", async () => {
      const { store } = await make();
      expect(await store.getMeta("cursor")).toBeNull();
      await store.putMeta("cursor", "c1");
      await store.putMeta("cursor", "c2");
      await store.putMeta("role", "member");
      expect(await store.getMeta("cursor")).toBe("c2");
      expect(await store.getMeta("role")).toBe("member");
    });

    it("wipe removes settings, secrets, snapshots and meta", async () => {
      const { store } = await make();
      await store.putSettings({ ...DEFAULT_SETTINGS, poll_minutes: 15 }, 0);
      await store.putSecret("token", SECRET);
      await store.putSnapshot(snapshot("todo-1"));
      await store.putMeta("cursor", "c1");
      await store.wipe();
      expect(await store.getSettings()).toEqual({ settings: DEFAULT_SETTINGS, rev: 0 });
      expect(await store.getSecret("token")).toBeNull();
      expect(await store.snapshots()).toEqual([]);
      expect(await store.getMeta("cursor")).toBeNull();
    });
  });
}
