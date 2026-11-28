import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { FeedChange, FeedList, FeedListGroup } from "../sync/feed.ts";
import { MirrorStore } from "../sync/store.ts";
import type { Edits } from "./edits.ts";
import type { Route } from "./route.ts";
import { nameFromInput } from "./views/NamePrompt.tsx";
import { Sidebar, afterListDelete, confirmDelete, deleteMessage } from "./views/Sidebar.tsx";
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
    expect(afterListDelete({ view: "list", id: "A", task: "t1" }, "A")).toEqual({ view: "smart", list: "my_day" });
  });

  it("leaves any other route as it is", () => {
    const routes: Route[] = [
      { view: "list", id: "B", task: "t1" },
      { view: "smart", list: "all", task: "t1" },
      { view: "search", q: "x", all: false, includeCompleted: true },
    ];
    for (const r of routes) expect(afterListDelete(r, "A")).toBe(r);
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
        onListDeleted: () => {},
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
