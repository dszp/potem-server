// What GET /settings reports in `status` beyond the lifecycle fields: the
// role, the held deletions, the blocked lists of the last pass and the dry
// run's planned writes (docs/SYNC-API.md 5.8). Nothing here reaches Ninety.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createNinetyAdapter } from "./handler";
import { ninetyWorld } from "./lifecycle-harness.test-support";
import { LIST_A, NOW, createdFor, setup, todo, todoId } from "./node-harness.test-support";

afterEach(() => {
  vi.restoreAllMocks();
});

async function status(a: ReturnType<typeof createNinetyAdapter>) {
  const res = await a.relay(
    new Request("https://adapter.internal/settings", { method: "GET", headers: { "x-potem-request-id": crypto.randomUUID() } }),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { status: Record<string, unknown> }).status;
}

async function fresh() {
  const h = await setup();
  const n = ninetyWorld(h, [todo(1)]);
  return { h, n, a: createNinetyAdapter(n.deps()) };
}

describe("status.role", () => {
  it("is null while unknown, then admin or member as the deleted-to-do read found it", async () => {
    const { h, a } = await fresh();
    expect((await status(a)).role).toBeNull();
    await h.store.putMeta("role", "member");
    expect((await status(a)).role).toBe("member");
    await h.store.putMeta("role", "admin");
    expect((await status(a)).role).toBe("admin");
    await h.store.putMeta("role", "owner-of-the-world");
    expect((await status(a)).role).toBeNull();
    await h.handler.drain();
  });
});

describe("status.pending_deletions", () => {
  it("is null with nothing held and the held count while a pass is held", async () => {
    const { h, a } = await fresh();
    expect((await status(a)).pending_deletions).toBeNull();
    await h.store.putMeta("deletions:held", JSON.stringify({ ids: ["a", "b", "c"], count: 3 }));
    expect((await status(a)).pending_deletions).toBe(3);
    // A cleared hold is stored as an empty string.
    await h.store.putMeta("deletions:held", "");
    expect((await status(a)).pending_deletions).toBeNull();
    await h.handler.drain();
  });
});

describe("a corrupt meta value", () => {
  it("reads as nothing held and never fails GET /settings", async () => {
    const { h, a } = await fresh();
    for (const bad of ["{not json", "[1,2]", '{"ids":[],"count":"3"}', "null", '{"ids":[],"count":-1}']) {
      await h.store.putMeta("deletions:held", bad);
      expect((await status(a)).pending_deletions, bad).toBeNull();
    }
    await h.handler.drain();
  });
});

describe("status.last_pass.blocked_lists", () => {
  it("is empty after a clean pass and names the blocked list ids after a pass that refused one", async () => {
    const { h, n, a } = await fresh();
    await n.enabled("active");
    await a.tick(NOW);
    const clean = (await status(a)).last_pass as { blocked_lists: string[] };
    expect(clean.blocked_lists).toEqual([]);

    // A task whose links the server hasn't read blocks its list.
    const stray = "00000000-0000-4000-8000-0000000000aa";
    await h.core.applyStandalone({ op: "task.create", sid: stray, list: LIST_A, fields: { title: "Links not read yet" }, order: "2026-12-01T00:00:00Z", now_ms: NOW.getTime() });
    h.db.prepare("UPDATE tasks SET checklist_synced_at = NULL WHERE task_id = ?").run(stray);
    await a.tick(new Date(NOW.getTime() + 60 * 60_000));
    const blocked = (await status(a)).last_pass as { blocked_lists: string[] };
    expect(blocked.blocked_lists).toEqual([LIST_A]);
    // Ids only: no reason is invented.
    expect(JSON.stringify(blocked)).not.toContain("reason");
    await h.handler.drain();
  });

  it("is empty for a pass that threw", async () => {
    const { h, a } = await fresh();
    await h.store.putMeta("last_pass", JSON.stringify({ at: NOW.toISOString(), state: "error", stopped: "exception", errors: 0 }));
    expect(((await status(a)).last_pass as { blocked_lists: string[] }).blocked_lists).toEqual([]);
    await h.handler.drain();
  });
});

describe("status.planned_writes", () => {
  it("is null unless writes is dry_run", async () => {
    const { h, a } = await fresh();
    expect((await status(a)).planned_writes).toBeNull();
    await h.handler.drain();
  });

  it("is the dry run's own records, ids and field names only", async () => {
    const { h, n, a } = await fresh();
    await h.store.putMeta("state", "active");
    expect((await n.inbound()).created).toBe(1);
    await n.setWrites("dry_run");
    await n.outbound();
    expect((await status(a)).planned_writes).toEqual([]);
    const r = await h.core.applyStandalone({ op: "task.update", task: createdFor(1), fields: { title: "Private owner title", status: "completed" }, now_ms: Date.now() });
    expect(r.ok).toBe(true);
    await n.outbound();
    const planned = (await status(a)).planned_writes;
    expect(planned).toEqual([{ todo: todoId(1), fields: ["title", "completed"], reason: "owner_edit", at: expect.any(String) }]);
    expect(JSON.stringify(planned)).not.toContain("Private");
    await h.handler.drain();
  });
});
