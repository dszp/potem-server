import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { FeedChange, FeedList, FeedListGroup } from "../sync/feed.ts";
import { MirrorStore } from "../sync/store.ts";
import type { Edits } from "./edits.ts";
import type { Route } from "./route.ts";
import { nameFromInput } from "./views/NamePrompt.tsx";
import { Sidebar, afterListDelete, confirmDelete, deleteMessage, leaveEndsPress, openTaskListId } from "./views/Sidebar.tsx";
import { menuItems, nextItem } from "./views/SidebarMenu.tsx";

function listData(over: Partial<FeedList> = {}): FeedList {
  return {
    name: "L", sync: "todo", wellknown: null, is_owner: true, is_shared: false, group_id: null,
    sort_key: null, theme: { color: null, background: null }, image_id: null, image_style: null, ...over,
  };
}
let seq = 0;
const list = (id: string, over: Partial<FeedList> = {}): FeedChange => ({
  kind: "list", id, seq: ++seq, deleted: false, data: listData(over),
});
const group = (id: string, data: FeedListGroup): FeedChange => ({ kind: "list_group", id, seq: ++seq, deleted: false, data });
const task = (id: string, listId: string): FeedChange => ({
  kind: "task", id, seq: ++seq, deleted: false, field_clock: {},
  data: {
    list_id: listId, title: "T", status: "notStarted", body: null, importance: "normal", categories: [],
    due: null, start: null, reminder: { on: false, at: null }, completed_at: null, recurrence: null,
    created_at: null, modified_at: null, order: null,
    my_day: { committed_day: null, committed_order: null, postponed_day: null },
    subresources_complete: true, steps: [], links: [], attachments: [], source: null,
  },
});

function storeOf(...changes: FeedChange[]): MirrorStore {
  const s = new MirrorStore();
  s.applyPage(changes);
  return s;
}

const labels = (items: ReturnType<typeof menuItems>) => items.map((i) => i.label);

describe("menuItems", () => {
  it("offers Rename and Delete for a list", () => {
    expect(labels(menuItems({ kind: "list", id: "A", name: "Errands", isDefault: false }, false))).toEqual([
      "Rename…",
      "Delete list…",
    ]);
  });

  it("offers nothing for the default list", () => {
    expect(menuItems({ kind: "list", id: "DEF", name: "Tasks", isDefault: true }, true)).toEqual([]);
  });

  it("offers the group items only when lists can be arranged", () => {
    const g = { kind: "group" as const, id: "G", name: "Work" };
    expect(menuItems(g, false)).toEqual([]);
    expect(labels(menuItems(g, true))).toEqual(["New list in group…", "Rename…", "Delete group…"]);
  });
});

describe("nextItem", () => {
  it("moves with the arrows, wraps, and jumps with Home and End", () => {
    expect(nextItem(0, "ArrowDown", 3)).toBe(1);
    expect(nextItem(2, "ArrowDown", 3)).toBe(0);
    expect(nextItem(0, "ArrowUp", 3)).toBe(2);
    expect(nextItem(1, "Home", 3)).toBe(0);
    expect(nextItem(1, "End", 3)).toBe(2);
    expect(nextItem(1, "a", 3)).toBeNull();
  });

  it("starts at the last item for ArrowUp, and the first for ArrowDown, when no item has focus", () => {
    expect(nextItem(-1, "ArrowUp", 3)).toBe(2);
    expect(nextItem(-1, "ArrowDown", 3)).toBe(0);
  });
});

describe("delete confirmation", () => {
  it("names the list or group in one sentence", () => {
    expect(deleteMessage({ kind: "list", id: "A", name: "Errands" })).toBe("Delete “Errands”? Its tasks are deleted too.");
    expect(deleteMessage({ kind: "group", id: "G", name: "Work" })).toBe("Delete the group “Work”? Its lists stay.");
  });

  it("confirming calls deleteList for a list and deleteGroup for a group", () => {
    const edits = { deleteList: vi.fn(), deleteGroup: vi.fn() };
    confirmDelete({ kind: "list", id: "A", name: "Errands" }, edits);
    expect(edits.deleteList).toHaveBeenCalledWith("A");
    expect(edits.deleteGroup).not.toHaveBeenCalled();
    confirmDelete({ kind: "group", id: "G", name: "Work" }, edits);
    expect(edits.deleteGroup).toHaveBeenCalledWith("G");
    expect(edits.deleteList).toHaveBeenCalledTimes(1);
  });
});

describe("afterListDelete", () => {
  it("goes to My Day, with no task open, when the deleted list is open", () => {
    expect(afterListDelete({ view: "list", id: "A", task: "t1" }, "A", "A")).toEqual({ view: "smart", list: "my_day" });
  });

  it("closes an open task from the deleted list in any other view", () => {
    expect(afterListDelete({ view: "smart", list: "all", task: "t1" }, "A", "A")).toEqual({ view: "smart", list: "all" });
    expect(afterListDelete({ view: "list", id: "B", task: "t1" }, "A", "A")).toEqual({ view: "list", id: "B" });
    expect(afterListDelete({ view: "search", q: "x", all: true, includeCompleted: true, task: "t1" }, "A", "A")).toEqual({
      view: "search", q: "x", all: true, includeCompleted: true,
    });
  });

  it("keeps an open task from another list open", () => {
    const routes: Route[] = [
      { view: "list", id: "B", task: "t1" },
      { view: "smart", list: "all", task: "t1" },
      { view: "search", q: "x", all: false, includeCompleted: true, task: "t1" },
    ];
    for (const r of routes) expect(afterListDelete(r, "A", "B")).toBe(r);
  });

  it("leaves a route with no task open as it is", () => {
    const r: Route = { view: "smart", list: "important" };
    expect(afterListDelete(r, "A", null)).toBe(r);
  });
});

describe("openTaskListId", () => {
  const s = storeOf(list("A", { name: "A" }), task("t1", "A"));
  const at = "2026-11-27T12:00:00.000Z";

  it("is the open task's list, or null with no task open or an unknown task", () => {
    expect(openTaskListId({ view: "smart", list: "all", task: "t1" }, s)).toBe("A");
    expect(openTaskListId({ view: "smart", list: "all" }, s)).toBeNull();
    expect(openTaskListId({ view: "smart", list: "all", task: "nope" }, s)).toBeNull();
  });

  it("finds a task created on this device and not yet on the server", () => {
    const p = storeOf(list("A", { name: "A" }));
    p.setPending([{ id: "m1", at, op: "task.create", sid: "new", fields: { list_id: "A", title: "New" } }], {
      today: "2026-11-27", defaultListId: "A",
    });
    expect(openTaskListId({ view: "smart", list: "all", task: "new" }, p)).toBe("A");
  });
});

describe("leaveEndsPress", () => {
  it("is true for a mouse, whose pointer leaving the button means the press was dragged off", () => {
    expect(leaveEndsPress("mouse")).toBe(true);
  });

  it("is false for touch and pen, whose pointer leaves after every tap, before the click", () => {
    expect(leaveEndsPress("touch")).toBe(false);
    expect(leaveEndsPress("pen")).toBe(false);
  });
});

describe("nameFromInput", () => {
  it("trims, and is null for a blank name", () => {
    expect(nameFromInput("  Errands ")).toBe("Errands");
    expect(nameFromInput("   ")).toBeNull();
  });
});

describe("Sidebar markup", () => {
  const store = storeOf(
    group("G", { name: "Work", sort_key: "2026-11-20T10:00:00Z" }),
    list("DEF", { name: "Tasks", wellknown: "defaultList" }),
    list("A", { name: "Errands", sort_key: "2026-11-21T10:00:00Z" }),
    list("B", { name: "Clients", group_id: "G", sort_key: "2026-11-19T10:00:00Z" }),
  );
  const render = (canArrange: boolean) =>
    renderToStaticMarkup(
      createElement(Sidebar, {
        store,
        route: { view: "smart", list: "my_day" },
        today: "2026-11-27",
        onNavigate: () => {},
        footer: null,
        edits: {} as Edits,
        canArrange,
        onListCreated: () => {},
        onDeletingList: () => {},
      }),
    );

  it("gives each list but the default one a named ⋯ button", () => {
    const html = render(true);
    expect(html).toContain('aria-label="More actions for Errands"');
    expect(html).toContain('aria-label="More actions for Clients"');
    expect(html).toContain('aria-label="More actions for Work"');
    expect(html).not.toContain('aria-label="More actions for Tasks"');
  });

  it("shows New group, and the group's ⋯ button, only when lists can be arranged", () => {
    const arranged = render(true);
    expect(arranged).toContain(">New list</button>");
    expect(arranged).toContain(">New group</button>");
    const plain = render(false);
    expect(plain).toContain(">New list</button>");
    expect(plain).not.toContain(">New group</button>");
    expect(plain).not.toContain('aria-label="More actions for Work"');
    expect(plain).toContain('aria-label="More actions for Errands"');
  });
});
