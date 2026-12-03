import { describe, expect, it, vi } from "vitest";
import type { FeedChange, FeedList, FeedListGroup, FeedTask } from "./feed";
import type { Mutation, Op, Position } from "./mutation";
import { compareSidebarOrder } from "./order-key";
import { smartCounts, smartListTasks } from "./smart-lists";
import { MirrorStore } from "./store";

const TODAY = "2026-11-27";
const CTX = { today: TODAY, defaultListId: "INBOX" };

function taskData(over: Partial<FeedTask> = {}): FeedTask {
  return {
    list_id: "L1", title: "T", status: "notStarted", body: null, importance: "normal", categories: [],
    due: null, start: null, reminder: { on: false, at: null }, completed_at: null, recurrence: null,
    created_at: "2026-11-01T10:00:00Z", modified_at: "2026-11-01T10:00:00Z", order: null,
    my_day: { committed_day: null, committed_order: null, postponed_day: null },
    subresources_complete: true, steps: [], links: [], attachments: [], source: null, ...over,
  };
}
function listData(over: Partial<FeedList> = {}): FeedList {
  return {
    name: "L", sync: "todo", wellknown: null, is_owner: true, is_shared: false, group_id: null,
    sort_key: null, theme: { color: null, background: null }, image_id: null, image_style: null, ...over,
  };
}
let seq = 0;
const task = (id: string, over: Partial<FeedTask> = {}): FeedChange => ({
  kind: "task", id, seq: ++seq, deleted: false, data: taskData(over), field_clock: {},
});
const list = (id: string, over: Partial<FeedList> = {}): FeedChange => ({
  kind: "list", id, seq: ++seq, deleted: false, data: listData({ name: id, ...over }),
});
const group = (id: string, over: Partial<FeedListGroup> = {}): FeedChange => ({
  kind: "list_group", id, seq: ++seq, deleted: false, data: { name: id, sort_key: null, ...over },
});

let mid = 0;
function mut(op: Op, sid: string, fields?: Record<string, unknown>, position?: Position): Mutation {
  mid += 1;
  return {
    id: `m${mid}`, at: `2026-11-27T12:00:${String(mid % 60).padStart(2, "0")}.000Z`, op, sid,
    ...(fields ? { fields } : {}), ...(position ? { position } : {}),
  };
}
const move = (op: Op, sid: string, position: Position) => mut(op, sid, undefined, position);

// Keys in the server's form, latest (top) first.
const K3 = "2026-11-03T00:00:00.0000000Z";
const K2 = "2026-11-02T00:00:00.0000000Z";
const K1 = "2026-11-01T00:00:00.0000000Z";

// A sidebar: the default list, then A (K3), group G (K2) holding X (K3) and Y (K1), then B (K1).
function sidebar(...extra: FeedChange[]): MirrorStore {
  const s = new MirrorStore();
  s.applyPage([
    list("INBOX", { wellknown: "defaultList" }),
    list("A", { sort_key: K3 }),
    group("G", { sort_key: K2 }),
    list("X", { group_id: "G", sort_key: K3 }),
    list("Y", { group_id: "G", sort_key: K1 }),
    list("B", { sort_key: K1 }),
    ...extra,
  ]);
  return s;
}
// The sidebar's top-level order as ids, a group as "id[members]", sorted as
// app/model.ts sidebarTree sorts (the default list first, then by key).
function tree(s: MirrorStore): string[] {
  const groups = new Set(s.groups().map((g) => g.id));
  const byOrder = (a: { sort_key: string | null; name: string | null }, b: { sort_key: string | null; name: string | null }) =>
    compareSidebarOrder({ key: a.sort_key, name: a.name ?? "" }, { key: b.sort_key, name: b.name ?? "" });
  const inGroup = (l: { group_id: string | null }) => (l.group_id !== null && groups.has(l.group_id) ? l.group_id : null);
  const defaults = s.lists().filter((l) => l.wellknown === "defaultList").map((l) => l.id);
  const top = [
    ...s.lists().filter((l) => l.wellknown !== "defaultList" && inGroup(l) === null).map((l) => ({ ...l, label: l.id })),
    ...s.groups().map((g) => ({
      ...g,
      label: `${g.id}[${s.lists().filter((l) => inGroup(l) === g.id).sort(byOrder).map((l) => l.id).join(",")}]`,
    })),
  ].sort(byOrder);
  return [...defaults, ...top.map((e) => e.label)];
}
const pend = (s: MirrorStore, ...ms: Mutation[]) => s.setPending(ms, CTX);

describe("pending list and group edits", () => {
  it("list.create shows a new list above every top-level sibling", () => {
    const s = sidebar();
    pend(s, mut("list.create", "N", { name: "New" }));
    expect(s.list("N")).toMatchObject({
      id: "N", name: "New", sync: "todo", wellknown: null, group_id: null, image_id: null, image_style: null,
      is_owner: true, is_shared: false,
    });
    expect(tree(s)).toEqual(["INBOX", "N", "A", "G[X,Y]", "B"]);
    expect(s.baseLists().some((l) => l.id === "N")).toBe(false);
  });

  it("list.update copies its fields; a theme color keeps the background", () => {
    const s = sidebar(list("C", { theme: { color: "blue", background: "bg" } }));
    pend(s, mut("list.update", "C", {
      name: "Renamed", group_id: "G", theme: { color: "dark_red" }, sync: "reference",
      image_id: "img", image_style: { focus_x: 0.5 },
    }));
    expect(s.list("C")).toMatchObject({
      name: "Renamed", group_id: "G", theme: { color: "dark_red", background: "bg" }, sync: "reference",
      image_id: "img", image_style: { focus_x: 0.5 },
    });
    expect(s.baseLists().find((l) => l.id === "C")?.name).toBe("C");
  });

  it("list.update {sync: excluded} hides the list and its tasks", () => {
    const s = sidebar(task("t1", { list_id: "A" }));
    pend(s, mut("list.update", "A", { sync: "excluded" }));
    expect(s.list("A")).toBeUndefined();
    expect(s.task("t1")).toBeUndefined();
  });

  it("list.delete removes the list", () => {
    const s = sidebar();
    pend(s, mut("list.delete", "A"));
    expect(s.list("A")).toBeUndefined();
    expect(s.lists().map((l) => l.id)).not.toContain("A");
    expect(tree(s)).toEqual(["INBOX", "G[X,Y]", "B"]);
  });

  it("list.reorder places a top-level list among the lists and groups", () => {
    const s = sidebar();
    pend(s, move("list.reorder", "A", { after: "G" }));
    expect(tree(s)).toEqual(["INBOX", "G[X,Y]", "A", "B"]);
    pend(s, move("list.reorder", "B", { top: true }));
    expect(tree(s)).toEqual(["INBOX", "B", "A", "G[X,Y]"]);
  });

  it("list.reorder inside a group moves among the group's lists", () => {
    const s = sidebar();
    pend(s, move("list.reorder", "X", { bottom: true }));
    expect(tree(s)).toEqual(["INBOX", "A", "G[Y,X]", "B"]);
  });

  it("list.reorder naming a non-sibling shows nothing", () => {
    const s = sidebar();
    pend(s, move("list.reorder", "X", { after: "A" }));
    expect(s.list("X")?.sort_key).toBe(K3);
  });

  it("list_group.create shows a group at its position, or at the top without one", () => {
    const s = sidebar();
    pend(s, mut("list_group.create", "H", { name: "New group" }, { before: "B" }));
    expect(tree(s)).toEqual(["INBOX", "A", "G[X,Y]", "H[]", "B"]);
    pend(s, mut("list_group.create", "H", { name: "New group" }));
    expect(tree(s)).toEqual(["INBOX", "H[]", "A", "G[X,Y]", "B"]);
    expect(s.groups().find((g) => g.id === "H")?.name).toBe("New group");
    expect(s.baseGroups().map((g) => g.id)).toEqual(["G"]);
  });

  it("list_group.update renames the group", () => {
    const s = sidebar();
    pend(s, mut("list_group.update", "G", { name: "Renamed" }));
    expect(s.groups()[0]).toMatchObject({ id: "G", name: "Renamed", sort_key: K2 });
  });

  it("list_group.reorder moves the group", () => {
    const s = sidebar();
    pend(s, move("list_group.reorder", "G", { bottom: true }));
    expect(tree(s)).toEqual(["INBOX", "A", "B", "G[X,Y]"]);
  });

  it("list_group.delete removes the group; its lists go to top level by sort_key", () => {
    const s = sidebar();
    pend(s, mut("list_group.delete", "G"));
    expect(s.groups()).toEqual([]);
    expect(s.list("X")).toMatchObject({ group_id: null, sort_key: K3 });
    expect(s.list("Y")).toMatchObject({ group_id: null, sort_key: K1 });
    // X ties A on K3 and Y ties B on K1; ties sort by name.
    expect(tree(s)).toEqual(["INBOX", "A", "X", "B", "Y"]);
  });

  it("a rejected create and its update both leaving the queue show the base again", () => {
    const s = sidebar();
    const before = tree(s);
    pend(s, mut("list.create", "N", { name: "Plans" }), mut("list.update", "N", { group_id: "G" }));
    expect(tree(s)).toEqual(["INBOX", "A", "G[N,X,Y]", "B"]);
    pend(s);
    expect(tree(s)).toEqual(before);
    expect(s.list("N")).toBeUndefined();
    expect(s.lists()).toBe(s.baseLists());
  });

  it("a pending list delete hides that list's tasks from tasks(), counts and All", () => {
    const s = sidebar(task("t1", { list_id: "A" }), task("t2", { list_id: "B" }));
    expect(smartCounts(s, { today: TODAY }).all).toBe(2);
    pend(s, mut("list.delete", "A"));
    expect(s.task("t1")).toBeUndefined();
    expect(s.baseTask("t1")).toBeDefined();
    expect(s.tasks().map((t) => t.id)).toEqual(["t2"]);
    expect(smartCounts(s, { today: TODAY }).all).toBe(1);
    expect(smartListTasks(s, "all", { today: TODAY }).map((t) => t.id)).toEqual(["t2"]);
  });

  it("notifies lists when a list op changes what lists() returns, and tasks when tasks hide", () => {
    const s = sidebar(task("t1", { list_id: "A" }));
    const lists = vi.fn(), tasks = vi.fn(), t1 = vi.fn();
    s.subscribe("lists", lists);
    s.subscribe("tasks", tasks);
    s.subscribe({ task: "t1" }, t1);
    pend(s, mut("list.update", "B", { name: "Renamed" }));
    expect(lists).toHaveBeenCalledTimes(1);
    expect(tasks).not.toHaveBeenCalled();
    const del = mut("list.delete", "A");
    pend(s, mut("list.update", "B", { name: "Renamed" }), del);
    expect(lists).toHaveBeenCalledTimes(2);
    expect(tasks).toHaveBeenCalledTimes(1);
    expect(t1).toHaveBeenCalledTimes(1);
    // A task-only change to the queue leaves lists alone.
    pend(s, mut("list.update", "B", { name: "Renamed" }), del, mut("task.update", "t9", { title: "x" }));
    expect(lists).toHaveBeenCalledTimes(2);
  });

  it("seal() drops list overlays", () => {
    const s = sidebar();
    pend(s, mut("list.update", "A", { name: "Renamed" }), mut("list_group.delete", "G"));
    s.seal();
    expect(s.list("A")?.name).toBe("A");
    expect(s.groups().map((g) => g.id)).toEqual(["G"]);
  });

  it("clear() (a 410 resync) keeps them", () => {
    const s = sidebar();
    pend(s, mut("list.create", "N", { name: "Plans" }), mut("list.update", "A", { name: "Renamed" }));
    s.clear();
    expect(s.list("N")?.name).toBe("Plans");
    expect(s.list("A")).toBeUndefined();
    s.applyPage([list("A", { sort_key: K3 })]);
    expect(s.list("A")?.name).toBe("Renamed");
  });

  it("a pulled list shows under the edits still pending for it", () => {
    const s = sidebar();
    pend(s, mut("list.update", "A", { name: "Renamed" }));
    s.applyPage([list("A", { sort_key: K1, theme: { color: "blue", background: null } })]);
    expect(s.list("A")).toMatchObject({ name: "Renamed", sort_key: K1, theme: { color: "blue" } });
  });

  it("a pending list.delete hides the list's tasks even before the list's page arrives", () => {
    const s = new MirrorStore();
    s.setPending([mut("list.delete", "A")], CTX);
    s.clear();
    s.applyPage([task("t1", { list_id: "A" }), task("t2", { list_id: "B" })]);
    expect(s.task("t1")).toBeUndefined();
    expect(s.tasks().map((t) => t.id)).toEqual(["t2"]);
  });

  it("a rejected list.delete leaving the queue shows its tasks again and notifies their keys", () => {
    const s = sidebar(task("t1", { list_id: "A" }), task("t2", { list_id: "B" }));
    pend(s, mut("list.delete", "A"));
    expect(s.task("t1")).toBeUndefined();
    const tasks = vi.fn(), t1 = vi.fn(), t2 = vi.fn();
    s.subscribe("tasks", tasks);
    s.subscribe({ task: "t1" }, t1);
    s.subscribe({ task: "t2" }, t2);
    pend(s);
    expect(s.task("t1")?.list_id).toBe("A");
    expect(s.tasks().map((t) => t.id).sort()).toEqual(["t1", "t2"]);
    expect(s.list("A")).toBeDefined();
    expect(tasks).toHaveBeenCalledTimes(1);
    expect(t1).toHaveBeenCalledTimes(1);
    expect(t2).not.toHaveBeenCalled();
  });

  it("a setPending that changes nothing keeps the lists() and groups() arrays", () => {
    const s = sidebar();
    const rename = mut("list.update", "A", { name: "Renamed" });
    pend(s, rename);
    const lists = s.lists(), groups = s.groups();
    pend(s, rename);
    expect(s.lists()).toBe(lists);
    expect(s.groups()).toBe(groups);
    pend(s, rename, mut("task.update", "t9", { title: "x" }));
    expect(s.lists()).toBe(lists);
    expect(s.groups()).toBe(groups);
  });
});
