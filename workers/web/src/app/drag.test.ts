import { describe, expect, it } from "vitest";
import { announce, blockStrayFileDrops, dropIndex, dropRelation, dropZone, pointerFraction, sidebarDrop, startsDrag } from "./drag.ts";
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

  it("a drop on a row it doesn't know, from another container, goes nowhere", () => {
    expect(dropIndex(["b", "c"], "x", "zz")).toBeNull();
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

  it("in My Day, a task in it only through the due-today rule is draggable only when dueToday is on", () => {
    expect(draggableTasks(rows, { view: "smart", list: "my_day" }, today, task, true, false)).toEqual(["a", "c"]);
    expect(draggableTasks(rows, { view: "smart", list: "my_day" }, today, task, true, true)).toEqual(["a", "b", "c"]);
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

describe("dropZone", () => {
  const g = { kind: "group" as const, id: "G", groupId: null };
  const l = { kind: "list" as const, id: "L", groupId: null };
  it("splits a group's row into above, into and below for a list", () => {
    expect(dropZone(g, 0.1, true)).toBe("above");
    expect(dropZone(g, 0.24, true)).toBe("above");
    expect(dropZone(g, 0.25, true)).toBe("into");
    expect(dropZone(g, 0.5, true)).toBe("into");
    expect(dropZone(g, 0.75, true)).toBe("into");
    expect(dropZone(g, 0.8, true)).toBe("below");
  });
  it("splits any other row, and a group's row for a group, in halves", () => {
    expect(dropZone(l, 0.4, true)).toBe("above");
    expect(dropZone(l, 0.6, true)).toBe("below");
    expect(dropZone(g, 0.4, false)).toBe("above");
    expect(dropZone(g, 0.6, false)).toBe("below");
  });
  it("a fraction outside the row counts as its nearer edge", () => {
    expect(dropZone(g, -0.5, true)).toBe("above");
    expect(dropZone(g, 1.5, true)).toBe("below");
  });
  it("has no zone without a pointer (a keyboard drag), and only below for the default list", () => {
    expect(dropZone(g, null, true)).toBeNull();
    expect(dropZone({ kind: "default", id: "HOME", groupId: null }, 0.1, true)).toBe("below");
  });
});

describe("sidebarDrop by pointer", () => {
  // Top level: L1, G1 (open: A, B, C), L2, G2 (empty), G3 (closed: X).
  const layout = {
    top: ["L1", "G1", "L2", "G2", "G3"],
    groups: new Map<string, string[]>([["G1", ["A", "B", "C"]], ["G2", []], ["G3", ["X"]]]),
  };
  const open = (id: string) => id === "G1";
  const list = (id: string, groupId: string | null = null) => ({ kind: "list" as const, id, groupId });
  const group = (id: string) => ({ kind: "group" as const, id, groupId: null });

  it("a list in the top quarter of a group's row goes above the group", () => {
    expect(sidebarDrop(layout, list("L2"), group("G1"), 0.1, open)).toEqual({
      kind: "list", sid: "L2", groupId: null, index: 1, shown: ["L1", "G1", "G2", "G3"], relation: "above",
    });
    // Out of a group, directly above another group.
    expect(sidebarDrop(layout, list("B", "G1"), group("G2"), 0.1, open)).toMatchObject({ groupId: null, index: 3, relation: "above" });
  });

  it("a list in the middle of a group's row goes into it at the top", () => {
    expect(sidebarDrop(layout, list("L2"), group("G3"), 0.5, open)).toEqual({
      kind: "list", sid: "L2", groupId: "G3", index: 0, shown: ["X"], relation: "into",
    });
  });

  it("a list in the bottom quarter goes below a closed or empty group, and into an open one", () => {
    expect(sidebarDrop(layout, list("L1"), group("G3"), 0.9, open)).toEqual({
      kind: "list", sid: "L1", groupId: null, index: 4, shown: ["G1", "L2", "G2", "G3"], relation: "below",
    });
    expect(sidebarDrop(layout, list("L1"), group("G2"), 0.9, open)).toMatchObject({ groupId: null, index: 3, relation: "below" });
    expect(sidebarDrop(layout, list("L1"), group("G1"), 0.9, open)).toMatchObject({ groupId: "G1", index: 0, relation: "into" });
  });

  it("a list on the lower half of another group's last list goes to that group's bottom", () => {
    expect(sidebarDrop(layout, list("L1"), list("C", "G1"), 0.7, open)).toEqual({
      kind: "list", sid: "L1", groupId: "G1", index: 3, shown: ["A", "B", "C"], relation: "below",
    });
    expect(sidebarDrop(layout, list("L1"), list("C", "G1"), 0.3, open)).toMatchObject({ index: 2, relation: "above" });
  });

  it("within one container, the half picks the side", () => {
    expect(sidebarDrop(layout, list("A", "G1"), list("B", "G1"), 0.7, open)).toMatchObject({ index: 1, relation: "below" });
    expect(sidebarDrop(layout, list("A", "G1"), list("B", "G1"), 0.3, open)).toMatchObject({ index: 0, relation: "same" });
  });

  it("a group goes above or below a row by halves, and below the group of a list in one", () => {
    expect(sidebarDrop(layout, group("G3"), group("G1"), 0.3, open)).toMatchObject({ kind: "group", index: 1, relation: "above" });
    expect(sidebarDrop(layout, group("G3"), group("G1"), 0.7, open)).toMatchObject({ kind: "group", index: 2, relation: "below" });
    expect(sidebarDrop(layout, group("G3"), list("B", "G1"), 0.3, open)).toMatchObject({ kind: "group", index: 2, relation: "below" });
    expect(sidebarDrop(layout, group("G2"), list("L2"), 0.7, open)).toMatchObject({ kind: "group", index: 3, relation: "same" });
  });
});

describe("sidebarDrop with the default list inside a group", () => {
  const layout = {
    top: ["G"],
    groups: new Map<string, string[]>([["G", ["HOME", "A", "B"]]]),
    fixed: new Set(["HOME"]),
  };
  const home = { kind: "default" as const, id: "HOME", groupId: "G" };
  const list = (id: string, groupId: string | null = null) => ({ kind: "list" as const, id, groupId });
  const group = { kind: "group" as const, id: "G", groupId: null };

  it("a drop into the group lands below the default list, never above", () => {
    expect(sidebarDrop(layout, list("L"), group, 0.5, () => true)).toEqual({
      kind: "list", sid: "L", groupId: "G", index: 1, shown: ["HOME", "A", "B"], relation: "into",
    });
    expect(sidebarDrop(layout, list("L"), group)).toMatchObject({ index: 1 });
  });

  it("a drop on the default list lands just below it", () => {
    expect(sidebarDrop(layout, list("B", "G"), home, 0.1, () => true)).toMatchObject({ groupId: "G", index: 1, relation: "below" });
    expect(sidebarDrop(layout, list("A", "G"), home, 0.1, () => true)).toMatchObject({ index: 1, relation: "same" });
  });
});

describe("sidebarDragModel with a grouped default list", () => {
  const item = (id: string, isDefault = false) => ({ id, name: id, emoji: null, isDefault, accent: null, count: 0 });
  it("keeps it in the group's members as a fixed entry and a target", () => {
    const { layout, refs } = sidebarDragModel({
      top: [{ kind: "group", id: "G", name: "G", lists: [item("HOME", true), item("A")] }],
      reference: [],
    });
    expect(layout.groups.get("G")).toEqual(["HOME", "A"]);
    expect([...(layout.fixed ?? [])]).toEqual(["HOME"]);
    expect(refs.get("HOME")).toEqual({ kind: "default", id: "HOME", groupId: "G" });
  });
});

describe("sidebarDrop below a group whose only list is the dragged one", () => {
  const layout = { top: ["G", "L"], groups: new Map<string, string[]>([["G", ["A"]]]) };
  it("goes below the group, at the top level: with A out, its lists don't show", () => {
    // The page says G shows lists (it is open and holds A); the drop leaves A out.
    expect(sidebarDrop(layout, { kind: "list", id: "A", groupId: "G" }, { kind: "group", id: "G", groupId: null }, 0.9, () => true)).toEqual({
      kind: "list", sid: "A", groupId: null, index: 1, shown: ["G", "L"], relation: "below",
    });
  });
});

describe("pointerFraction", () => {
  it("is the pointer's height within the row, or null without a pointer or a row", () => {
    const rect = { top: 100, height: 40 };
    expect(pointerFraction({ x: 0, y: 110 }, rect)).toBe(0.25);
    expect(pointerFraction({ x: 0, y: 150 }, rect)).toBe(1.25);
    expect(pointerFraction(null, rect)).toBeNull();
    expect(pointerFraction({ x: 0, y: 110 }, undefined)).toBeNull();
    expect(pointerFraction({ x: 0, y: 110 }, { top: 100, height: 0 })).toBeNull();
  });
});

describe("blockStrayFileDrops", () => {
  // An event as the window sees it: types from the drag, maybe already taken by a pane.
  function dragEvent(type: string, types: string[], taken = false) {
    const e = new Event(type, { cancelable: true });
    const dataTransfer = { types, dropEffect: "move" };
    Object.defineProperty(e, "dataTransfer", { value: dataTransfer });
    if (taken) e.preventDefault();
    return { e, dataTransfer };
  }

  it("stops the browser opening a file dragged or dropped anywhere outside a drop target", () => {
    const target = new EventTarget();
    blockStrayFileDrops(target);
    const over = dragEvent("dragover", ["Files"]);
    target.dispatchEvent(over.e);
    expect(over.e.defaultPrevented).toBe(true);
    expect(over.dataTransfer.dropEffect).toBe("none");
    const drop = dragEvent("drop", ["Files"]);
    target.dispatchEvent(drop.e);
    expect(drop.e.defaultPrevented).toBe(true);
  });

  it("leaves drags without files alone", () => {
    const target = new EventTarget();
    blockStrayFileDrops(target);
    for (const type of ["dragover", "drop"]) {
      const d = dragEvent(type, ["text/plain"]);
      target.dispatchEvent(d.e);
      expect(d.e.defaultPrevented).toBe(false);
      expect(d.dataTransfer.dropEffect).toBe("move");
    }
  });

  it("keeps the drop effect a pane that takes the files chose", () => {
    const target = new EventTarget();
    blockStrayFileDrops(target);
    const over = dragEvent("dragover", ["Files"], true);
    over.dataTransfer.dropEffect = "copy";
    target.dispatchEvent(over.e);
    expect(over.dataTransfer.dropEffect).toBe("copy");
  });

  it("returns a function that stops blocking", () => {
    const target = new EventTarget();
    blockStrayFileDrops(target)();
    const d = dragEvent("drop", ["Files"]);
    target.dispatchEvent(d.e);
    expect(d.e.defaultPrevented).toBe(false);
  });
});
