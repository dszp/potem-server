import { describe, expect, it } from "vitest";
import type { FeedChange } from "./feed";
import type { Mutation } from "./mutation";
import type { StoredMutation, SyncStorage } from "./storage";

type FeedKind = FeedChange["kind"];

// Rows here carry only what storage looks at (kind, id, deleted); the data is
// opaque to it, so a stand-in object is enough.
function row(kind: FeedKind, id: string, seq = 1): FeedChange {
  return { kind, id, seq, deleted: false, data: { marker: `${kind}:${id}` } } as unknown as FeedChange;
}
function deletion(kind: FeedKind, id: string, seq = 2): FeedChange {
  return { kind, id, seq, deleted: true };
}
function mut(id: string): StoredMutation["mutation"] {
  return { id, at: "2026-01-01T00:00:00.000Z", op: "task.update", sid: "s1" } as Mutation;
}
const unsent = (id: string): StoredMutation => ({ mutation: mut(id), state: "unsent" });
const applied = (id: string): StoredMutation => ({ mutation: mut(id), state: "applied" });
const keys = (rows: readonly FeedChange[]) => rows.map((r) => `${r.kind}:${r.id}`).sort();

/** The shared contract every SyncStorage implementation runs (IndexedDB and Rust later). */
// `make` may be async (IndexedDB opens asynchronously); each case awaits it
// before its first call, so the calls under test reach the storage directly.
export function describeStorageContract(name: string, make: () => SyncStorage | Promise<SyncStorage>): void {
  describe(`SyncStorage contract: ${name}`, () => {
    it("an empty storage loads as no cursor, incomplete, no rows, no outbox", async () => {
      expect(await (await make()).load()).toEqual({ cursor: null, complete: false, rows: [], outbox: [] });
    });

    it("a deletion record removes its row and is not itself stored", async () => {
      const s = await make();
      await s.commit({ rows: [row("task", "a"), row("task", "b")], cursor: "c1" });
      await s.commit({ rows: [deletion("task", "a")], cursor: "c2" });
      const a = await s.load();
      expect(keys(a.rows)).toEqual(["task:b"]);
      expect(a.cursor).toBe("c2");
    });

    it("rows key on (kind, id): a list and a task with one id are two rows", async () => {
      const s = await make();
      await s.commit({ rows: [row("list", "x"), row("task", "x")] });
      expect(keys((await s.load()).rows)).toEqual(["list:x", "task:x"]);
    });

    it("a later row for the same (kind, id) replaces the earlier one", async () => {
      const s = await make();
      await s.commit({ rows: [row("task", "a", 1)] });
      await s.commit({ rows: [row("task", "a", 5)] });
      const { rows } = await s.load();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.seq).toBe(5);
    });

    it("reset replaces every row, keeps the outbox, and sets cursor and complete", async () => {
      const s = await make();
      await s.commit({ rows: [row("task", "old")], putMutations: [unsent("m1")] });
      await s.commit({ reset: true, rows: [row("task", "new")], cursor: "c9", complete: true });
      const a = await s.load();
      expect(keys(a.rows)).toEqual(["task:new"]);
      expect(a.outbox.map((m) => m.mutation.id)).toEqual(["m1"]);
      expect(a.cursor).toBe("c9");
      expect(a.complete).toBe(true);
    });

    it("putMutations twice for one id keeps its first position and takes the second state", async () => {
      const s = await make();
      await s.commit({ putMutations: [unsent("m1"), unsent("m2")] });
      await s.commit({ putMutations: [applied("m1")] });
      const { outbox } = await s.load();
      expect(outbox.map((m) => `${m.mutation.id}:${m.state}`)).toEqual(["m1:applied", "m2:unsent"]);
    });

    it("dropMutations removes the named ids and ignores an unknown id", async () => {
      const s = await make();
      await s.commit({ putMutations: [unsent("m1"), unsent("m2")] });
      await s.commit({ dropMutations: ["m1", "never-existed"] });
      expect((await s.load()).outbox.map((m) => m.mutation.id)).toEqual(["m2"]);
    });

    it("keeps rows of every kind, theme_image and app_settings included", async () => {
      const s = await make();
      const kinds: FeedKind[] = ["task", "list", "list_group", "theme_image", "app_settings"];
      await s.commit({ rows: kinds.map((k) => row(k, "id1")) });
      expect(keys((await s.load()).rows)).toEqual(kinds.map((k) => `${k}:id1`).sort());
    });

    it("meta returns what setMeta stored, null for an unset key, and survives a reset", async () => {
      const s = await make();
      expect(await s.meta("client_id")).toBeNull();
      await s.setMeta("client_id", "abc");
      expect(await s.meta("client_id")).toBe("abc");
      await s.commit({ reset: true, rows: [] });
      expect(await s.meta("client_id")).toBe("abc");
    });

    it("erase loads as empty and clears meta", async () => {
      const s = await make();
      await s.commit({ rows: [row("task", "a")], cursor: "c", complete: true, putMutations: [unsent("m1")] });
      await s.setMeta("server_id", "srv");
      await s.erase();
      expect(await s.load()).toEqual({ cursor: null, complete: false, rows: [], outbox: [] });
      expect(await s.meta("server_id")).toBeNull();
    });

    it("erase is final: a later commit or setMeta rejects and stores nothing", async () => {
      const s = await make();
      await s.erase();
      await expect(s.commit({ rows: [row("task", "late")], cursor: "c", putMutations: [unsent("m1")] })).rejects.toThrow();
      await expect(s.setMeta("server_id", "srv")).rejects.toThrow();
      expect(await s.load()).toEqual({ cursor: null, complete: false, rows: [], outbox: [] });
      expect(await s.meta("server_id")).toBeNull();
    });

    it("load returns copies: mutating the result does not change the next load", async () => {
      const s = await make();
      await s.commit({ rows: [row("task", "a")], putMutations: [unsent("m1")] });
      const first = await s.load();
      (first.rows as FeedChange[]).push(row("task", "intruder"));
      (first.outbox as StoredMutation[]).push(unsent("intruder"));
      const second = await s.load();
      expect(keys(second.rows)).toEqual(["task:a"]);
      expect(second.outbox.map((m) => m.mutation.id)).toEqual(["m1"]);
    });

    it("copies on the way out: mutating a loaded row or mutation does not change the next load", async () => {
      const s = await make();
      await s.commit({ rows: [row("task", "a")], putMutations: [unsent("m1")] });
      const first = await s.load();
      (first.rows[0] as unknown as { data: { marker: string } }).data.marker = "changed";
      first.outbox[0]!.state = "applied";
      first.outbox[0]!.mutation.sid = "changed";
      const second = await s.load();
      expect((second.rows[0] as unknown as { data: { marker: string } }).data.marker).toBe("task:a");
      expect(second.outbox[0]).toEqual(unsent("m1"));
    });

    it("copies on the way in: mutating an object after commit does not change the next load", async () => {
      const s = await make();
      const r = row("task", "a");
      const m = unsent("m1");
      await s.commit({ rows: [r], putMutations: [m] });
      (r as unknown as { data: { marker: string } }).data.marker = "changed";
      m.state = "applied";
      m.mutation.sid = "changed";
      const a = await s.load();
      expect((a.rows[0] as unknown as { data: { marker: string } }).data.marker).toBe("task:a");
      expect(a.outbox[0]).toEqual(unsent("m1"));
    });

    it("copies on the way in at call time: mutating after an un-awaited commit does not change what is stored", async () => {
      const s = await make();
      // A commit queued behind a slow one, so a late copy would see the change.
      const slow = s.commit({ rows: Array.from({ length: 200 }, (_, i) => row("task", `t${i}`)) });
      const r = row("task", "a");
      const m = unsent("m1");
      const pending = s.commit({ rows: [r], putMutations: [m] });
      (r as unknown as { data: { marker: string } }).data.marker = "changed";
      m.state = "applied";
      m.mutation.sid = "changed";
      await Promise.all([slow, pending]);
      const a = await s.load();
      const stored = a.rows.find((x) => x.id === "a") as unknown as { data: { marker: string } };
      expect(stored.data.marker).toBe("task:a");
      expect(a.outbox[0]).toEqual(unsent("m1"));
    });

    it("a commit with a mutation lacking a string id rejects and changes nothing", async () => {
      const s = await make();
      await s.commit({ rows: [row("task", "a")], cursor: "c1", putMutations: [unsent("m1")] });
      const bad = { mutation: { ...mut("x"), id: 7 }, state: "unsent" } as unknown as StoredMutation;
      await expect(
        s.commit({ rows: [row("task", "b")], cursor: "c2", complete: true, putMutations: [unsent("m2"), bad], dropMutations: ["m1"] }),
      ).rejects.toThrow();
      const a = await s.load();
      expect(keys(a.rows)).toEqual(["task:a"]);
      expect(a.cursor).toBe("c1");
      expect(a.complete).toBe(false);
      expect(a.outbox.map((m) => m.mutation.id)).toEqual(["m1"]);
    });

    it("an id both put and dropped in one commit is gone: drops apply after puts", async () => {
      const s = await make();
      await s.commit({ putMutations: [unsent("m1"), unsent("m2")], dropMutations: ["m1"] });
      expect((await s.load()).outbox.map((m) => m.mutation.id)).toEqual(["m2"]);
    });

    it("writes apply in call order: a large commit not awaited, then a reset, ends with no rows", async () => {
      const s = await make();
      const many = Array.from({ length: 300 }, (_, i) => row("task", `t${i}`));
      const first = s.commit({ rows: many, cursor: "c1" });
      // The lapse reset in editing.ts: nothing to encrypt, so it is ready to write first.
      const second = s.commit({ reset: true, rows: [] });
      await Promise.all([first, second]);
      const a = await s.load();
      expect(a.rows).toEqual([]);
      expect(a.cursor).toBe("c1");
    });

    it("setMeta calls not awaited apply in call order: the last call wins", async () => {
      const s = await make();
      const writes = ["a", "b", "c"].map((v) => s.setMeta("client_id", v.repeat(v === "a" ? 4000 : 1)));
      await Promise.all(writes);
      expect(await s.meta("client_id")).toBe("c");
    });

    it("a commit with a row lacking a string id rejects and changes nothing", async () => {
      const s = await make();
      await s.commit({ rows: [row("task", "a")], cursor: "c1", putMutations: [unsent("m1")] });
      const bad = { kind: "task", id: 7, seq: 1, deleted: false } as unknown as FeedChange;
      await expect(
        s.commit({
          reset: true,
          rows: [row("task", "b"), bad],
          cursor: "c2",
          complete: true,
          putMutations: [unsent("m2")],
          dropMutations: ["m1"],
        }),
      ).rejects.toThrow();
      const a = await s.load();
      expect(keys(a.rows)).toEqual(["task:a"]);
      expect(a.cursor).toBe("c1");
      expect(a.complete).toBe(false);
      expect(a.outbox.map((m) => m.mutation.id)).toEqual(["m1"]);
    });
  });
}
