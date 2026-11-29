// applyStandalone for lists and list groups (standalone mode): each change goes through
// the real triggers, and the assertions read the change feed a client sees.
import { describe, it, expect } from "vitest";
import { openDatabase } from "../src/hosts/node/sqlite-db";
import { prepareNodeEnv } from "../src/hosts/node/env";
import type { FeedChange } from "@potem/core/index/feed-types";

const vars = {
  MS_TENANT_ID: "tenant",
  MS_CLIENT_ID: "client",
  MS_CLIENT_SECRET: "test-secret",
  OWNER_EMAIL: "owner@example.com",
};

async function index(source: "standalone" | "graph") {
  const { core } = await prepareNodeEnv(openDatabase(":memory:"), source === "standalone" ? { ...vars, SYNC_SOURCE: "standalone" } : vars);
  return core;
}

// A standalone index starts with its default list; these checks are about the others.
const notDefault = (c: FeedChange) => c.kind === "list" && (c as { data?: { wellknown?: string } }).data?.wellknown !== "defaultList";

function pull(core: Awaited<ReturnType<typeof index>>, cursor: string | null): { cursor: string; changes: FeedChange[] } {
  const r = core.syncChanges({ cursor, limit: 1000, scope: "all" });
  if (!r.ok) throw new Error(r.error);
  return { cursor: r.page.cursor, changes: r.page.changes };
}

describe("applyStandalone: lists and groups", () => {
  it("list.create appears in the feed under its sid", async () => {
    const core = await index("standalone");
    expect(await core.applyStandalone({ op: "list.create", sid: "list-example-1", name: "Example" })).toEqual({
      ok: true,
      key: "list-example-1",
    });
    const lists = pull(core, null).changes.filter(notDefault);
    expect(lists).toHaveLength(1);
    expect(lists[0].id).toBe("list-example-1");
    expect((lists[0] as { data: { name: string } }).data.name).toBe("Example");
  });

  it("list.create with a taken sid is sid_in_use and changes nothing", async () => {
    const core = await index("standalone");
    await core.applyStandalone({ op: "list.create", sid: "list-example-1", name: "Example" });
    const before = pull(core, null);
    expect(await core.applyStandalone({ op: "list.create", sid: "list-example-1", name: "Other" })).toEqual({
      ok: false,
      reason: "sid_in_use",
    });
    expect(pull(core, before.cursor).changes).toEqual([]);
    const lists = pull(core, null).changes.filter(notDefault);
    expect((lists[0] as { data: { name: string } }).data.name).toBe("Example");
  });

  it("list.rename and list.appearance change the list in the feed", async () => {
    const core = await index("standalone");
    await core.applyStandalone({ op: "list.create", sid: "list-example-1", name: "Example" });
    await core.applyStandalone({ op: "list_group.create", sid: "group-example-1", name: "Group", order: "2026-11-28T10:00:00Z" });
    const { cursor } = pull(core, null);
    expect(await core.applyStandalone({ op: "list.rename", list: "list-example-1", name: "Renamed" })).toMatchObject({ ok: true });
    expect(
      await core.applyStandalone({
        op: "list.appearance",
        list: "list-example-1",
        theme_color: "teal",
        group_id: "group-example-1",
        order: "2026-11-28T11:00:00Z",
      }),
    ).toMatchObject({ ok: true });
    const l = pull(core, cursor).changes.find((c) => c.kind === "list") as unknown as { data: Record<string, unknown> };
    expect(l.data).toMatchObject({
      name: "Renamed",
      group_id: "group-example-1",
      sort_key: "2026-11-28T11:00:00.0000000Z",
      theme: { color: "teal" },
    });
    expect(await core.applyStandalone({ op: "list.rename", list: "nope", name: "x" })).toEqual({ ok: false, reason: "not_found" });
    expect(await core.applyStandalone({ op: "list.appearance", list: "list-example-1", group_id: "nope" })).toMatchObject({
      ok: false,
      reason: "not_found",
      field: "group_id",
    });
  });

  it("list.delete removes its tasks from the feed", async () => {
    const core = await index("standalone");
    await core.applyStandalone({ op: "list.create", sid: "list-example-1", name: "Example" });
    core.upsertTask({ id: "list-example-1-t1", title: "Task", status: "notStarted" } as never, "list-example-1");
    const { cursor, changes } = pull(core, null);
    const taskSid = changes.find((c) => c.kind === "task")!.id;
    expect(await core.applyStandalone({ op: "list.delete", list: "list-example-1" })).toEqual({ ok: true, key: "list-example-1" });
    const deleted = pull(core, cursor).changes.filter((c) => c.deleted).map((c) => `${c.kind}:${c.id}`).sort();
    expect(deleted).toEqual([`list:list-example-1`, `task:${taskSid}`].sort());
    expect(await core.applyStandalone({ op: "list.delete", list: "list-example-1" })).toEqual({ ok: false, reason: "not_found" });
  });

  it("list_group.delete ungroups its lists", async () => {
    const core = await index("standalone");
    await core.applyStandalone({ op: "list.create", sid: "list-example-1", name: "Example" });
    await core.applyStandalone({ op: "list_group.create", sid: "group-example-1", name: "Group", order: "2026-11-28T10:00:00Z" });
    await core.applyStandalone({ op: "list.appearance", list: "list-example-1", group_id: "group-example-1", order: "2026-11-28T11:00:00Z" });
    const { cursor } = pull(core, null);
    expect(await core.applyStandalone({ op: "list_group.delete", group: "group-example-1" })).toMatchObject({ ok: true });
    const changes = pull(core, cursor).changes;
    const list = changes.find((c) => c.kind === "list") as unknown as { data: Record<string, unknown> };
    expect(list.data.group_id).toBeNull();
    expect(list.data.sort_key).toBe("2026-11-28T11:00:00.0000000Z");
    expect(changes.find((c) => c.kind === "list_group")).toMatchObject({ id: "group-example-1", deleted: true });
  });

  it("list_group.update renames and reorders", async () => {
    const core = await index("standalone");
    await core.applyStandalone({ op: "list_group.create", sid: "group-example-1", name: "Group", order: "2026-11-28T10:00:00Z" });
    const { cursor } = pull(core, null);
    await core.applyStandalone({ op: "list_group.update", group: "group-example-1", name: "Renamed", order: "2026-11-28T12:00:00Z" });
    const g = pull(core, cursor).changes.find((c) => c.kind === "list_group") as unknown as { data: Record<string, unknown> };
    expect(g.data).toEqual({ name: "Renamed", sort_key: "2026-11-28T12:00:00.0000000Z" });
    expect(await core.applyStandalone({ op: "list_group.update", group: "nope", name: "x" })).toEqual({ ok: false, reason: "not_found" });
  });

  it("applyStandalone refuses in graph mode", async () => {
    const core = await index("graph");
    const before = pull(core, null);
    expect(await core.applyStandalone({ op: "list.create", sid: "list-example-1", name: "Example" })).toEqual({
      ok: false,
      reason: "not_standalone",
    });
    expect(pull(core, before.cursor).changes).toEqual([]);
    expect(pull(core, null).changes.filter((c) => c.kind === "list")).toEqual([]);
  });
});
