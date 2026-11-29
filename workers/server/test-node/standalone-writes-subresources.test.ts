// applyStandalone for steps, links, My Day and attachments (standalone mode): each change
// goes through the real triggers, and the assertions read the change feed.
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

async function index() {
  const { core } = await prepareNodeEnv(openDatabase(":memory:"), vars);
  await core.applyStandalone({ op: "list.create", sid: "list-example-1", name: "Example" });
  await core.applyStandalone({
    op: "task.create", sid: "task-example-1", list: "list-example-1",
    fields: { title: "Write report" }, order: "2026-11-28T10:00:00Z", now_ms: NOW,
  });
  return core;
}
type Core = Awaited<ReturnType<typeof index>>;

function pull(core: Core, cursor: string | null): { cursor: string; changes: FeedChange[] } {
  const r = core.syncChanges({ cursor, limit: 1000, scope: "all" });
  if (!r.ok) throw new Error(r.error);
  return { cursor: r.page.cursor, changes: r.page.changes };
}
const feedTask = (core: Core, sid = "task-example-1"): FeedTask => {
  const c = pull(core, null).changes.find((x) => x.kind === "task" && x.id === sid);
  if (!c || c.deleted) throw new Error(`no live task ${sid}`);
  return (c as { data: FeedTask }).data;
};
const addStep = (core: Core, sid: string, title = "Draft", checked = false, now = NOW) =>
  core.applyStandalone({ op: "step.create", sid, task: "task-example-1", title, checked, now_ms: now });

describe("applyStandalone: steps", () => {
  it("step create, check, rename, delete reach the feed", async () => {
    const core = await index();
    const c0 = pull(core, null).cursor;
    expect(await addStep(core, "step-example-1")).toEqual({ ok: true, key: "step-example-1" });
    expect(pull(core, c0).changes.map((c) => c.id)).toContain("task-example-1");
    expect(feedTask(core)).toMatchObject({
      subresources_complete: true,
      steps: [{ id: "step-example-1", title: "Draft", checked: false, checked_at: null, created_at: new Date(NOW).toISOString() }],
    });

    const later = NOW + 60_000;
    await core.applyStandalone({ op: "step.update", step: "step-example-1", checked: true, now_ms: later });
    expect(feedTask(core).steps[0]).toMatchObject({ checked: true, checked_at: new Date(later).toISOString() });
    await core.applyStandalone({ op: "step.update", step: "step-example-1", title: "Draft v2", now_ms: later });
    expect(feedTask(core).steps[0]).toMatchObject({ title: "Draft v2", checked: true });
    await core.applyStandalone({ op: "step.update", step: "step-example-1", checked: false, now_ms: later });
    expect(feedTask(core).steps[0]).toMatchObject({ checked: false, checked_at: null });

    await core.applyStandalone({ op: "step.order", step: "step-example-1", order: "2026-11-28T11:00:00Z" });
    expect(feedTask(core).steps[0].order).toBe("2026-11-28T11:00:00.0000000Z");

    const c1 = pull(core, null).cursor;
    expect(await core.applyStandalone({ op: "step.delete", step: "step-example-1" })).toEqual({ ok: true, key: "step-example-1" });
    expect(feedTask(core).steps).toEqual([]);
    expect(pull(core, c1).changes.map((c) => c.id)).toContain("task-example-1");
  });

  it("has_checklist follows the steps and unknown rows are refused", async () => {
    const core = await index();
    await addStep(core, "step-example-1");
    await addStep(core, "step-example-2", "Review");
    await core.applyStandalone({ op: "step.delete", step: "step-example-1" });
    expect(feedTask(core).steps).toHaveLength(1);
    await core.applyStandalone({ op: "step.delete", step: "step-example-2" });
    expect(feedTask(core).steps).toHaveLength(0);
    expect(await core.applyStandalone({ op: "step.update", step: "nope", title: "x", now_ms: NOW })).toMatchObject({ ok: false, reason: "not_found" });
    expect(await core.applyStandalone({ op: "step.delete", step: "nope" })).toMatchObject({ ok: false, reason: "not_found" });
    expect(await core.applyStandalone({ op: "step.create", sid: "s", task: "nope", title: "x", checked: false, now_ms: NOW })).toMatchObject({ ok: false, reason: "not_found" });
    expect(await addStep(core, "step-example-3")).toMatchObject({ ok: true });
    expect(await addStep(core, "step-example-3")).toEqual({ ok: false, reason: "sid_in_use" });
  });

  it("a completed task keeps its steps", async () => {
    const core = await index();
    await addStep(core, "step-example-1");
    await core.applyStandalone({ op: "task.update", task: "task-example-1", fields: { status: "completed" }, now_ms: NOW });
    expect(feedTask(core)).toMatchObject({ status: "completed", steps: [{ id: "step-example-1", title: "Draft" }] });
  });

  it("a step created checked carries checked_at", async () => {
    const core = await index();
    await addStep(core, "step-example-1", "Done already", true);
    expect(feedTask(core).steps[0]).toMatchObject({ checked: true, checked_at: new Date(NOW).toISOString() });
  });
});

describe("applyStandalone: My Day", () => {
  it("myday writes only the keys given", async () => {
    const core = await index();
    await core.applyStandalone({ op: "myday", task: "task-example-1", committed_order: "2026-11-28T05:58:49Z" });
    expect(feedTask(core).my_day).toEqual({ committed_day: null, committed_order: "2026-11-28T05:58:49.0000000Z", postponed_day: null });
    await core.applyStandalone({ op: "myday", task: "task-example-1", committed_day: "2026-11-28" });
    expect(feedTask(core).my_day).toEqual({ committed_day: "2026-11-28", committed_order: "2026-11-28T05:58:49.0000000Z", postponed_day: null });
    await core.applyStandalone({ op: "myday", task: "task-example-1", committed_day: null, postponed_day: "2026-11-28" });
    expect(feedTask(core).my_day).toEqual({ committed_day: null, committed_order: "2026-11-28T05:58:49.0000000Z", postponed_day: "2026-11-28" });
    expect(await core.applyStandalone({ op: "myday", task: "nope" })).toMatchObject({ ok: false, reason: "not_found" });
  });
});

describe("applyStandalone: links", () => {
  it("link create/update/delete", async () => {
    const core = await index();
    expect(await core.applyStandalone({ op: "link.create", sid: "link-example-1", task: "task-example-1", url: "https://example.com/a", title: "Spec" }))
      .toEqual({ ok: true, key: "link-example-1" });
    expect(feedTask(core).links).toMatchObject([{ id: "link-example-1", url: "https://example.com/a", title: "Spec" }]);
    await core.applyStandalone({ op: "link.update", link: "link-example-1", title: "Spec v2" });
    expect(feedTask(core).links[0]).toMatchObject({ url: "https://example.com/a", title: "Spec v2" });
    await core.applyStandalone({ op: "link.update", link: "link-example-1", url: "https://example.com/b" });
    expect(feedTask(core).links[0]).toMatchObject({ url: "https://example.com/b", title: "Spec v2" });
    await core.applyStandalone({ op: "link.delete", link: "link-example-1" });
    expect(feedTask(core).links).toEqual([]);
    expect(await core.applyStandalone({ op: "link.delete", link: "link-example-1" })).toMatchObject({ ok: false, reason: "not_found" });
    expect(await core.applyStandalone({ op: "link.create", sid: "l", task: "nope", url: "https://example.com", title: "t" })).toMatchObject({ ok: false, reason: "not_found" });
  });
});

describe("applyStandalone: attachments", () => {
  it("attachment.create shows in the task's attachments", async () => {
    const core = await index();
    expect(await core.applyStandalone({ op: "attachment.create", sid: "att-example-1", task: "task-example-1", name: "notes.txt", size: 12, content_type: "text/plain" }))
      .toEqual({ ok: true, key: "att-example-1" });
    expect(feedTask(core).attachments).toEqual([{ id: "att-example-1", name: "notes.txt", size: 12, content_type: "text/plain" }]);
    expect(await core.applyStandalone({ op: "attachment.delete", attachment: "att-example-1" })).toEqual({ ok: true, key: "att-example-1" });
    expect(feedTask(core).attachments).toEqual([]);
    expect(await core.applyStandalone({ op: "attachment.delete", attachment: "att-example-1" })).toMatchObject({ ok: false, reason: "not_found" });
  });
});
