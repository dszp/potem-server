import { describe, expect, it } from "vitest";
import { announce, dropIndex, dropRelation, sidebarDrop, startsDrag } from "./drag.ts";
import { sidebarDragModel } from "./views/Sidebar.tsx";
import { draggableTasks } from "./views/TaskList.tsx";

describe("dropIndex", () => {
  const ids = ["a", "b", "c", "d"];

  it("moving down takes the place of the row it is dropped on, so it lands below it", () => {
    // [b, c, a, d]: index 2 among [b, c, d], after c.
    expect(dropIndex(ids, "a", "c")).toBe(2);
  });

  it("moving up lands above the row it is dropped on", () => {
    // [a, d, b, c]: index 1 among [a, b, c], after a.
    expect(dropIndex(ids, "d", "b")).toBe(1);
  });

  it("to the top", () => {
    expect(dropIndex(ids, "c", "a")).toBe(0);
  });

  it("to the bottom", () => {
    // Index 3 among [a, b, c]: after c, the last.
    expect(dropIndex(ids, "b", "d")).toBe(3);
  });

  it("a drop on itself returns the current index: the no-op", () => {
    expect(dropIndex(ids, "b", "b")).toBe(1);
    expect(dropIndex(ids, "d", "d")).toBe(3);
  });

  it("from another container lands above the row it is dropped on", () => {
    expect(dropIndex(["b", "c"], "x", "c")).toBe(1);
    expect(dropIndex(["b", "c"], "x", "b")).toBe(0);
  });

  it("a drop on a row it doesn't know returns the current index", () => {
    expect(dropIndex(ids, "c", "zz")).toBe(2);
  });
});

describe("dropRelation", () => {
  const ids = ["a", "b", "c"];
  it("names where the moved row goes relative to the one it is over", () => {
    expect(dropRelation(ids, "a", "c")).toBe("below");
    expect(dropRelation(ids, "c", "a")).toBe("above");
    expect(dropRelation(ids, "b", "b")).toBe("same");
    expect(dropRelation(["b", "c"], "x", "c")).toBe("above");
  });
});

describe("sidebarDrop", () => {
  // Top level (the default list left out): list L1, group G1, list L2, group G2.
  const layout = {
    top: ["L1", "G1", "L2", "G2"],
    groups: new Map<string, string[]>([
      ["G1", ["A", "B", "C"]],
      ["G2", []],
    ]),
  };
  const list = (id: string, groupId: string | null = null) => ({ kind: "list" as const, id, groupId });
  const group = (id: string) => ({ kind: "group" as const, id, groupId: null });
  const home = { kind: "default" as const, id: "HOME", groupId: null };

  it("a list dropped on a group's row goes into that group at the top", () => {
    expect(sidebarDrop(layout, list("L2"), group("G1"))).toEqual({
      kind: "list", sid: "L2", groupId: "G1", index: 0, shown: ["A", "B", "C"], relation: "into",
    });
    expect(sidebarDrop(layout, list("L1"), group("G2"))).toEqual({
      kind: "list", sid: "L1", groupId: "G2", index: 0, shown: [], relation: "into",
    });
  });

  it("a list dropped on its own group's row goes to that group's top", () => {
    expect(sidebarDrop(layout, list("C", "G1"), group("G1"))).toMatchObject({ groupId: "G1", index: 0, shown: ["A", "B"] });
  });

  it("a list sorts within its group", () => {
    expect(sidebarDrop(layout, list("A", "G1"), list("C", "G1"))).toEqual({
      kind: "list", sid: "A", groupId: "G1", index: 2, shown: ["B", "C"], relation: "below",
    });
  });

  it("a list sorts at the top level", () => {
    expect(sidebarDrop(layout, list("L2"), list("L1"))).toEqual({
      kind: "list", sid: "L2", groupId: null, index: 0, shown: ["L1", "G1", "G2"], relation: "above",
    });
  });

  it("a list dropped on a list in another group moves into it above that list", () => {
    expect(sidebarDrop(layout, list("L1"), list("B", "G1"))).toEqual({
      kind: "list", sid: "L1", groupId: "G1", index: 1, shown: ["A", "B", "C"], relation: "above",
    });
  });

  it("a list from a group dropped on a top-level list moves out above it", () => {
    expect(sidebarDrop(layout, list("B", "G1"), list("L2"))).toEqual({
      kind: "list", sid: "B", groupId: null, index: 2, shown: ["L1", "G1", "L2", "G2"], relation: "above",
    });
  });

  it("a drop on the default list goes just below it, never above", () => {
    expect(sidebarDrop(layout, list("B", "G1"), home)).toEqual({
      kind: "list", sid: "B", groupId: null, index: 0, shown: ["L1", "G1", "L2", "G2"], relation: "below",
    });
    expect(sidebarDrop(layout, group("G2"), home)).toEqual({
      kind: "group", sid: "G2", index: 0, shown: ["L1", "G1", "L2"], relation: "below",
    });
  });

  it("a group sorts at the top level", () => {
    expect(sidebarDrop(layout, group("G1"), list("L2"))).toEqual({
      kind: "group", sid: "G1", index: 2, shown: ["L1", "L2", "G2"], relation: "below",
    });
    expect(sidebarDrop(layout, group("G2"), group("G1"))).toEqual({
      kind: "group", sid: "G2", index: 1, shown: ["L1", "G1", "L2"], relation: "above",
    });
  });

  it("a group dropped on a list inside a group is placed by that group", () => {
    expect(sidebarDrop(layout, group("G2"), list("B", "G1"))).toMatchObject({ kind: "group", index: 1, relation: "above" });
  });

  it("a drop that leaves the item in its container at its index is in place", () => {
    expect(sidebarDrop(layout, list("A", "G1"), group("G1"))).toMatchObject({ groupId: "G1", index: 0, relation: "same" });
    expect(sidebarDrop(layout, list("L1"), home)).toMatchObject({ groupId: null, index: 0, relation: "same" });
    expect(sidebarDrop(layout, group("G1"), list("A", "G1"))).toMatchObject({ index: 1, relation: "same" });
  });

  it("a drop on itself keeps the current index", () => {
    expect(sidebarDrop(layout, group("G1"), group("G1"))).toMatchObject({ index: 1, relation: "same" });
    expect(sidebarDrop(layout, list("B", "G1"), list("B", "G1"))).toMatchObject({ groupId: "G1", index: 1, relation: "same" });
  });
});

describe("startsDrag", () => {
  const el = (match: boolean) => ({ closest: () => (match ? {} : null) });
  it("refuses a press on a control that keeps its own press", () => {
    expect(startsDrag(el(true))).toBe(false);
    expect(startsDrag(el(false))).toBe(true);
    expect(startsDrag(null)).toBe(true);
  });
});

describe("announce", () => {
  it("speaks short sentences", () => {
    expect(announce.start("Buy milk")).toBe("Picked up Buy milk.");
    expect(announce.over("Buy milk", "below", "Call Sam")).toBe("Buy milk is below Call Sam.");
    expect(announce.over("Buy milk", "into", "Home")).toBe("Buy milk is over the group Home.");
    expect(announce.over("Buy milk", null)).toBe("Buy milk is not over a place to drop.");
    expect(announce.end("Buy milk", "below", "Call Sam")).toBe("Moved Buy milk below Call Sam.");
    expect(announce.end("Buy milk", "above", "Call Sam")).toBe("Moved Buy milk above Call Sam.");
    expect(announce.end("Buy milk", "into", "Home")).toBe("Moved Buy milk into Home.");
    expect(announce.end("Buy milk", "same", "Buy milk")).toBe("Dropped Buy milk in its place.");
    expect(announce.end("Buy milk", null)).toBe("Dropped Buy milk in its place.");
    expect(announce.cancel("Buy milk")).toBe("Put Buy milk back in its place.");
  });
});

describe("draggableTasks", () => {
  const today = "2026-11-28";
  const rows = [
    { kind: "task" as const, id: "a" },
    { kind: "task" as const, id: "b" },
    { kind: "task" as const, id: "c" },
    { kind: "section" as const, key: "completed", label: "Completed", count: 1, toggle: true },
    { kind: "task" as const, id: "done" },
  ];
  // b is in My Day only because it is due today: it has no committed day.
  const committed: Record<string, string | null> = { a: today, b: null, c: today, done: today };
  const task = (id: string) => ({ my_day: { committed_day: committed[id] ?? null } });

  it("a list's open tasks, never its Completed section", () => {
    expect(draggableTasks(rows, { view: "list", id: "L" }, today, task, true)).toEqual(["a", "b", "c"]);
  });

  it("in My Day, only the tasks committed to it today", () => {
    expect(draggableTasks(rows, { view: "smart", list: "my_day" }, today, task, true)).toEqual(["a", "c"]);
  });

  it("no other smart list, and nothing when the view can't be edited", () => {
    for (const list of ["important", "planned", "all", "completed"] as const) {
      expect(draggableTasks(rows, { view: "smart", list }, today, task, true)).toEqual([]);
    }
    expect(draggableTasks(rows, { view: "list", id: "L" }, today, task, false)).toEqual([]);
    expect(draggableTasks(rows, { view: "smart", list: "my_day" }, today, task, false)).toEqual([]);
  });
});

describe("sidebarDragModel", () => {
  const item = (id: string, isDefault = false) => ({ id, name: `n-${id}`, emoji: null, isDefault, accent: null, count: 0 });
  it("leaves the default list out of the layout and makes it a drop target", () => {
    const { layout, refs } = sidebarDragModel({
      top: [
        { kind: "list", list: item("HOME", true) },
        { kind: "group", id: "G", name: "G", lists: [item("A"), item("B")] },
        { kind: "list", list: item("L") },
      ],
      reference: [item("R")],
    });
    expect(layout.top).toEqual(["G", "L"]);
    expect(layout.groups.get("G")).toEqual(["A", "B"]);
    expect(refs.get("HOME")).toEqual({ kind: "default", id: "HOME", groupId: null });
    expect(refs.get("A")).toEqual({ kind: "list", id: "A", groupId: "G" });
    // Reference lists don't move and take no drops.
    expect(refs.has("R")).toBe(false);
  });
});
