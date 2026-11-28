// applyLocal for tasks (local mode): each change goes through the real
// triggers, and the assertions read the change feed a client sees.
import { describe, it, expect } from "vitest";
import { openDatabase } from "../src/hosts/node/sqlite-db";
import { prepareNodeEnv } from "../src/hosts/node/env";
import type { FeedChange, FeedTask } from "@potem/core/index/feed-types";

const vars = {
  MS_TENANT_ID: "tenant",
  MS_CLIENT_ID: "client",
  MS_CLIENT_SECRET: "test-secret",
  OWNER_EMAIL: "owner@example.com",
  SYNC_SOURCE: "local",
};

const NOW = Date.UTC(2026, 10, 28, 15, 0, 0);

async function index(extra: Record<string, string> = {}) {
  const { core } = await prepareNodeEnv(openDatabase(":memory:"), { ...vars, ...extra });
  await core.applyLocal({ op: "list.create", sid: "list-example-1", name: "Example" });
  await core.applyLocal({ op: "list.create", sid: "list-example-2", name: "Other" });
  return core;
}
type Core = Awaited<ReturnType<typeof index>>;

function pull(core: Core, cursor: string | null): { cursor: string; changes: FeedChange[] } {
  const r = core.syncChanges({ cursor, limit: 1000, scope: "all" });
  if (!r.ok) throw new Error(r.error);
  return { cursor: r.page.cursor, changes: r.page.changes };
}
const feedTask = (core: Core, sid: string): FeedTask => {
  const c = pull(core, null).changes.find((x) => x.kind === "task" && x.id === sid);
  if (!c || c.deleted) throw new Error(`no live task ${sid}`);
  return (c as { data: FeedTask }).data;
};

const create = (core: Core, sid = "task-example-1", fields = {}, extra = {}) =>
  core.applyLocal({ op: "task.create", sid, list: "list-example-1", fields: { title: "Write report", ...fields }, order: "2026-11-28T10:00:00Z", now_ms: NOW, ...extra });

describe("applyLocal: tasks", () => {
  it("task.create then update shows the latest fields in the feed", async () => {
    const core = await index();
    expect(
      await create(core, "task-example-1", { due: "2026-12-01", importance: "high", categories: ["Example"] }),
    ).toEqual({ ok: true, key: "task-example-1" });
    expect(feedTask(core, "task-example-1")).toMatchObject({
      list_id: "list-example-1",
      title: "Write report",
      status: "notStarted",
      due: "2026-12-01",
      importance: "high",
      categories: ["Example"],
      order: "2026-11-28T10:00:00Z",
      created_at: new Date(NOW).toISOString(),
      modified_at: new Date(NOW).toISOString(),
      subresources_complete: true,
    });
    const later = NOW + 60_000;
    expect(
      await core.applyLocal({
        op: "task.update",
        task: "task-example-1",
        fields: { title: "Write final report", body: "Notes", due: null, importance: "low", categories: [] },
        now_ms: later,
      }),
    ).toEqual({ ok: true, key: "task-example-1" });
    const t = feedTask(core, "task-example-1");
    expect(t).toMatchObject({
      title: "Write final report",
      due: null,
      importance: "low",
      categories: [],
      body: { type: "text", content: "Notes" },
      modified_at: new Date(later).toISOString(),
    });
  });

  it("completing sets completed_at to today in TIMEZONE; reopening clears it", async () => {
    // 2026-11-29T03:00Z is still 28 November in New York.
    const core = await index({ TIMEZONE: "America/New_York" });
    await create(core);
    const at = Date.UTC(2026, 10, 29, 3, 0, 0);
    await core.applyLocal({ op: "task.update", task: "task-example-1", fields: { status: "completed" }, now_ms: at });
    expect(feedTask(core, "task-example-1")).toMatchObject({ status: "completed", completed_at: "2026-11-28" });
    await core.applyLocal({ op: "task.update", task: "task-example-1", fields: { status: "notStarted" }, now_ms: at });
    expect(feedTask(core, "task-example-1")).toMatchObject({ status: "notStarted", completed_at: null });
    await core.applyLocal({
      op: "task.update",
      task: "task-example-1",
      fields: { status: "completed", completed_date: "2026-11-20" },
      now_ms: at,
    });
    expect(feedTask(core, "task-example-1").completed_at).toBe("2026-11-20");
  });

  it("completing a recurring task throws and rolls back until recurrence lands", async () => {
    const core = await index();
    await create(core, "task-example-1", { recurrence: { pattern: { type: "daily", interval: 1 }, range: { type: "noEnd" } } });
    const before = pull(core, null);
    await expect(
      core.applyLocal({ op: "task.update", task: "task-example-1", fields: { status: "completed" }, now_ms: NOW + 1 }),
    ).rejects.toThrow(/recurrence not implemented/);
    expect(pull(core, before.cursor).changes).toEqual([]);
    expect(feedTask(core, "task-example-1").status).toBe("notStarted");
  });

  it("task.move keeps the sid and moves the steps", async () => {
    const core = await index();
    await create(core);
    core.replaceChecklistItems("task-example-1", "list-example-1", [
      { id: "step-example-1", displayName: "Step one", isChecked: false } as never,
    ]);
    const { cursor } = pull(core, null);
    expect(await core.applyLocal({ op: "task.move", task: "task-example-1", list: "list-example-2" })).toEqual({
      ok: true,
      key: "task-example-1",
    });
    const moved = pull(core, cursor).changes.filter((c) => c.kind === "task");
    expect(moved).toHaveLength(1);
    expect(moved[0].id).toBe("task-example-1");
    expect((moved[0] as { data: FeedTask }).data.list_id).toBe("list-example-2");
    expect((moved[0] as { data: FeedTask }).data.steps).toHaveLength(1);
    expect(core.getChecklistItems("task-example-1").map((s) => s.list_id)).toEqual(["list-example-2"]);
    expect(await core.applyLocal({ op: "task.move", task: "task-example-1", list: "nope" })).toMatchObject({
      ok: false,
      reason: "not_found",
      field: "list",
    });
    expect(await core.applyLocal({ op: "task.move", task: "nope", list: "list-example-2" })).toMatchObject({
      ok: false,
      reason: "not_found",
    });
  });

  it("task.order sets the sort key", async () => {
    const core = await index();
    await create(core);
    await core.applyLocal({ op: "task.order", task: "task-example-1", order: "2026-11-28T12:00:00Z" });
    expect(feedTask(core, "task-example-1").order).toBe("2026-11-28T12:00:00Z");
  });

  it("task.delete logs deletion of the task and its steps", async () => {
    const core = await index();
    await create(core);
    core.replaceChecklistItems("task-example-1", "list-example-1", [
      { id: "step-example-1", displayName: "Step one", isChecked: false } as never,
    ]);
    const { cursor } = pull(core, null);
    expect(await core.applyLocal({ op: "task.delete", task: "task-example-1" })).toEqual({ ok: true, key: "task-example-1" });
    const gone = pull(core, cursor).changes;
    expect(gone.filter((c) => c.kind === "task" && c.deleted).map((c) => c.id)).toEqual(["task-example-1"]);
    expect(core.getChecklistItems("task-example-1")).toEqual([]);
    expect(await core.applyLocal({ op: "task.delete", task: "task-example-1" })).toEqual({ ok: false, reason: "not_found" });
  });

  it("task.create on an unknown list is not_found and writes nothing", async () => {
    const core = await index();
    const before = pull(core, null);
    expect(
      await core.applyLocal({ op: "task.create", sid: "task-example-1", list: "nope", fields: { title: "x" }, order: "o", now_ms: NOW }),
    ).toMatchObject({ ok: false, reason: "not_found", field: "list" });
    expect(pull(core, before.cursor).changes).toEqual([]);
    // The sid was not claimed.
    expect(await create(core)).toMatchObject({ ok: true });
  });

  it("task.create with a taken sid is sid_in_use and leaves the task alone", async () => {
    const core = await index();
    await create(core, "task-example-1", { title: "First" });
    expect(await create(core, "task-example-1", { title: "Second" })).toEqual({ ok: false, reason: "sid_in_use" });
    expect(feedTask(core, "task-example-1").title).toBe("First");
  });

  it("an invalid date is refused before anything is written", async () => {
    const core = await index();
    expect(await create(core, "task-example-1", { due: "not a date" })).toEqual({ ok: false, reason: "invalid", field: "due" });
    expect(await create(core)).toMatchObject({ ok: true });
  });

  it("rule_link is written with the task", async () => {
    const core = await index();
    await create(core, "task-example-1", {}, { rule_link: { sid: "link-example-1", url: "https://example.com/a", title: "Example A" } });
    const t = feedTask(core, "task-example-1");
    expect(t.links).toEqual([expect.objectContaining({ id: "link-example-1", url: "https://example.com/a", title: "Example A" })]);
  });

  it("a rule_link whose sid is taken fails the create without writing the task", async () => {
    const core = await index();
    await create(core, "task-example-1", {}, { rule_link: { sid: "link-example-1", url: "https://example.com/a", title: "A" } });
    const before = pull(core, null);
    expect(
      await create(core, "task-example-2", {}, { rule_link: { sid: "link-example-1", url: "https://example.com/b", title: "B" } }),
    ).toEqual({ ok: false, reason: "sid_in_use" });
    expect(pull(core, before.cursor).changes).toEqual([]);
  });
});
