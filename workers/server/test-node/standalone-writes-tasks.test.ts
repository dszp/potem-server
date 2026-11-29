// applyStandalone for tasks (standalone mode): each change goes through the real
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
  SYNC_SOURCE: "standalone",
};

const NOW = Date.UTC(2026, 10, 28, 15, 0, 0);

async function index(extra: Record<string, string> = {}) {
  const { core } = await prepareNodeEnv(openDatabase(":memory:"), { ...vars, ...extra });
  await core.applyStandalone({ op: "list.create", sid: "list-example-1", name: "Example" });
  await core.applyStandalone({ op: "list.create", sid: "list-example-2", name: "Other" });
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

const liveTasks = (core: Core): Array<FeedTask & { id: string }> =>
  pull(core, null).changes.flatMap((c) => (c.kind === "task" && !c.deleted ? [{ ...(c as { data: FeedTask }).data, id: c.id }] : []));

const create = (core: Core, sid = "task-example-1", fields = {}, extra = {}) =>
  core.applyStandalone({ op: "task.create", sid, list: "list-example-1", fields: { title: "Write report", ...fields }, order: "2026-11-28T10:00:00Z", now_ms: NOW, ...extra });

describe("applyStandalone: tasks", () => {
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
      order: "2026-11-28T10:00:00.0000000Z",
      created_at: new Date(NOW).toISOString(),
      modified_at: new Date(NOW).toISOString(),
      subresources_complete: true,
    });
    const later = NOW + 60_000;
    expect(
      await core.applyStandalone({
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
    await core.applyStandalone({ op: "task.update", task: "task-example-1", fields: { status: "completed" }, now_ms: at });
    expect(feedTask(core, "task-example-1")).toMatchObject({ status: "completed", completed_at: "2026-11-28" });
    await core.applyStandalone({ op: "task.update", task: "task-example-1", fields: { status: "notStarted" }, now_ms: at });
    expect(feedTask(core, "task-example-1")).toMatchObject({ status: "notStarted", completed_at: null });
    await core.applyStandalone({
      op: "task.update",
      task: "task-example-1",
      fields: { status: "completed", completed_date: "2026-11-20" },
      now_ms: at,
    });
    expect(feedTask(core, "task-example-1").completed_at).toBe("2026-11-20");
  });

  const daily = { pattern: { type: "daily", interval: 1 }, range: { type: "noEnd", startDate: "2026-11-01" } };

  it("completing a repeating task inserts the next instance with a new sid", async () => {
    const core = await index();
    await create(core, "task-example-1", {
      due: "2026-11-30",
      recurrence: daily,
      reminder: "2026-11-30T09:00:00Z",
      isReminderOn: true,
      importance: "high",
      categories: ["Example"],
      body: "Notes",
    });
    core.replaceChecklistItems("task-example-1", "list-example-1", [
      { id: "step-example-1", displayName: "Step one", isChecked: true } as never,
      { id: "step-example-2", displayName: "Step two", isChecked: false } as never,
    ]);
    const { cursor } = pull(core, null);
    expect(
      await core.applyStandalone({ op: "task.update", task: "task-example-1", fields: { status: "completed" }, now_ms: NOW + 1 }),
    ).toEqual({ ok: true, key: "task-example-1" });

    const tasks = liveTasks(core);
    expect(tasks).toHaveLength(2);
    const done = tasks.find((t) => t.id === "task-example-1")!;
    const next = tasks.find((t) => t.id !== "task-example-1")!;
    expect(done).toMatchObject({ status: "completed", due: "2026-11-30" });
    expect(done.recurrence).toBeTruthy();
    expect(next.id).toMatch(/^[0-9a-f]{32}$/);
    expect(next).toMatchObject({
      list_id: "list-example-1",
      title: "Write report",
      status: "notStarted",
      due: "2026-12-01",
      importance: "high",
      categories: ["Example"],
      body: { content: "Notes" },
      reminder: { on: true, at: "2026-12-01T09:00:00.000Z" },
      completed_at: null,
      my_day: expect.anything(),
    });
    expect(next.recurrence).toEqual(daily);
    expect(next.steps.map((s) => [s.title, s.checked])).toEqual([["Step one", false], ["Step two", false]]);
    expect(next.steps.map((s) => s.id)).not.toContain("step-example-1");
    expect(next.links).toEqual([]);
    expect(pull(core, cursor).changes.some((c) => c.kind === "task" && c.id === next.id)).toBe(true);
  });

  it("the next reminder keeps its New York wall time across the DST change", async () => {
    const core = await index({ TIMEZONE: "America/New_York" });
    await create(core, "task-example-1", {
      due: "2026-10-31", recurrence: daily, reminder: "2026-10-31T09:00:00-04:00", isReminderOn: true,
    });
    await core.applyStandalone({ op: "task.update", task: "task-example-1", fields: { status: "completed" }, now_ms: NOW });
    const next = liveTasks(core).find((t) => t.id !== "task-example-1")!;
    expect(next).toMatchObject({ due: "2026-11-01", reminder: { on: true, at: "2026-11-01T14:00:00.000Z" } });
  });

  it("without a due date the reminder moves by the days from the completion date", async () => {
    const core = await index();
    await create(core, "task-example-1", { recurrence: daily, reminder: "2026-11-28T09:00:00Z", isReminderOn: true });
    await core.applyStandalone({ op: "task.update", task: "task-example-1", fields: { status: "completed" }, now_ms: NOW });
    const next = liveTasks(core).find((t) => t.id !== "task-example-1")!;
    expect(next).toMatchObject({ due: "2026-11-29", reminder: { at: "2026-11-29T09:00:00.000Z" } });
  });

  it("a failed next-instance insert rolls back the completion", async () => {
    const core = await index();
    await create(core, "task-example-1", { due: "2026-11-30", recurrence: daily });
    await create(core, "task-example-2");
    const before = pull(core, null);
    // The next instance would take a sid that another task already holds.
    expect(
      await core.applyStandalone(
        { op: "task.update", task: "task-example-1", fields: { status: "completed" }, now_ms: NOW + 1 },
        { mintSid: () => "task-example-2" },
      ),
    ).toMatchObject({ ok: false, reason: "sid_in_use" });
    expect(pull(core, before.cursor).changes).toEqual([]);
    expect(feedTask(core, "task-example-1").status).toBe("notStarted");
  });

  it("an ended range completes without a next instance", async () => {
    const core = await index();
    await create(core, "task-example-1", {
      due: "2026-11-30",
      recurrence: { pattern: { type: "daily", interval: 1 }, range: { type: "numbered", startDate: "2026-11-01", numberOfOccurrences: 1 } },
    });
    await core.applyStandalone({ op: "task.update", task: "task-example-1", fields: { status: "completed" }, now_ms: NOW + 1 });
    expect(liveTasks(core)).toHaveLength(1);
  });

  it("creating an already-completed repeating task also inserts the next instance, from today without a due date", async () => {
    const core = await index();
    await create(core, "task-example-1", { status: "completed", recurrence: daily });
    const tasks = liveTasks(core);
    expect(tasks).toHaveLength(2);
    expect(tasks.find((t) => t.id !== "task-example-1")).toMatchObject({ status: "notStarted", due: "2026-11-29" });
  });

  it("task.move keeps the sid and moves the steps", async () => {
    const core = await index();
    await create(core);
    core.replaceChecklistItems("task-example-1", "list-example-1", [
      { id: "step-example-1", displayName: "Step one", isChecked: false } as never,
    ]);
    const { cursor } = pull(core, null);
    expect(await core.applyStandalone({ op: "task.move", task: "task-example-1", list: "list-example-2" })).toEqual({
      ok: true,
      key: "task-example-1",
    });
    const moved = pull(core, cursor).changes.filter((c) => c.kind === "task");
    expect(moved).toHaveLength(1);
    expect(moved[0].id).toBe("task-example-1");
    expect((moved[0] as { data: FeedTask }).data.list_id).toBe("list-example-2");
    expect((moved[0] as { data: FeedTask }).data.steps).toHaveLength(1);
    expect(core.getChecklistItems("task-example-1").map((s) => s.list_id)).toEqual(["list-example-2"]);
    expect(await core.applyStandalone({ op: "task.move", task: "task-example-1", list: "nope" })).toMatchObject({
      ok: false,
      reason: "not_found",
      field: "list",
    });
    expect(await core.applyStandalone({ op: "task.move", task: "nope", list: "list-example-2" })).toMatchObject({
      ok: false,
      reason: "not_found",
    });
  });

  it("task.order sets the sort key", async () => {
    const core = await index();
    await create(core);
    await core.applyStandalone({ op: "task.order", task: "task-example-1", order: "2026-11-28T12:00:00Z" });
    expect(feedTask(core, "task-example-1").order).toBe("2026-11-28T12:00:00.0000000Z");
  });

  it("task.delete logs deletion of the task and its steps", async () => {
    const core = await index();
    await create(core);
    core.replaceChecklistItems("task-example-1", "list-example-1", [
      { id: "step-example-1", displayName: "Step one", isChecked: false } as never,
    ]);
    const { cursor } = pull(core, null);
    expect(await core.applyStandalone({ op: "task.delete", task: "task-example-1" })).toEqual({ ok: true, key: "task-example-1" });
    const gone = pull(core, cursor).changes;
    expect(gone.filter((c) => c.kind === "task" && c.deleted).map((c) => c.id)).toEqual(["task-example-1"]);
    expect(core.getChecklistItems("task-example-1")).toEqual([]);
    expect(await core.applyStandalone({ op: "task.delete", task: "task-example-1" })).toEqual({ ok: false, reason: "not_found" });
  });

  it("task.create on an unknown list is not_found and writes nothing", async () => {
    const core = await index();
    const before = pull(core, null);
    expect(
      await core.applyStandalone({ op: "task.create", sid: "task-example-1", list: "nope", fields: { title: "x" }, order: "o", now_ms: NOW }),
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
