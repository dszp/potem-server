import { describe, expect, it } from "vitest";
import type { FeedChange, FeedList, FeedTask } from "../sync/feed";
import { MirrorStore } from "../sync/store";
import {
  DEFAULT_START_COUNTS,
  laterCatchUpDay,
  myDaySuggestions,
  pagingButtons,
  readStartCounts,
  sectionTitle,
  startCount,
  writeStartCount,
} from "./suggestions.ts";

const TODAY = "2026-12-14"; // a Monday
const ZONE = "America/New_York";

function taskData(over: Partial<FeedTask> = {}): FeedTask {
  return {
    list_id: "L1", title: "T", status: "notStarted", body: null, importance: null, categories: [],
    due: null, start: null, reminder: { on: false, at: null }, completed_at: null, recurrence: null,
    created_at: null, modified_at: null, order: null,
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
  kind: "list", id, seq: ++seq, deleted: false, data: listData(over),
});
const committed = (day: string | null, order: string | null = null, postponed: string | null = null) => ({
  committed_day: day, committed_order: order, postponed_day: postponed,
});
function store(...changes: FeedChange[]): MirrorStore {
  const s = new MirrorStore();
  s.applyPage([
    list("L1", { name: "A", sort_key: "2" }),
    list("L2", { name: "B", sort_key: "1" }),
    list("REF", { sync: "reference" }),
    ...changes,
  ]);
  return s;
}
const run = (s: MirrorStore, remembered: string | null = null, dueTodayInMyDay = false) =>
  myDaySuggestions(s, { today: TODAY, timeZone: ZONE, remembered, dueTodayInMyDay });
const shape = (s: MirrorStore, remembered: string | null = null) =>
  run(s, remembered).map((x) => [x.kind, x.tasks.map((t) => t.id)]);

describe("myDaySuggestions", () => {
  it("leaves out completed tasks, reference and unknown lists, and today's My Day", () => {
    const s = store(
      task("done", { status: "completed", due: TODAY }),
      task("ref", { list_id: "REF", due: TODAY }),
      task("no-list", { list_id: null, due: TODAY }),
      task("unknown-list", { list_id: "GONE", due: TODAY }),
      task("mine", { due: TODAY, my_day: committed(TODAY) }),
      task("due", { due: TODAY }),
    );
    expect(shape(s)).toEqual([["later", ["due"]]]);
  });

  it("Yesterday takes the latest earlier My Day, in committed_order ascending with nulls last", () => {
    const s = store(
      task("old", { my_day: committed("2026-12-10", "1") }),
      task("b", { my_day: committed("2026-12-12", "2") }),
      task("none", { my_day: committed("2026-12-12", null) }),
      task("a", { my_day: committed("2026-12-12", "1") }),
    );
    const out = run(s);
    expect(out[0]).toMatchObject({ kind: "yesterday", day: "2026-12-12" });
    expect(out[0]!.tasks.map((t) => t.id)).toEqual(["a", "b", "none"]);
    expect(out.some((x) => x.tasks.some((t) => t.id === "old"))).toBe(false);
  });

  it("Yesterday keeps the remembered day rather than falling back to an older one", () => {
    const s = store(task("old", { my_day: committed("2026-12-10", "1") }));
    expect(shape(s, "2026-12-12")).toEqual([]);
    expect(laterCatchUpDay(run(s, "2026-12-12"), "2026-12-12")).toBeNull();
  });

  it("Yesterday ignores a remembered day that is today or later", () => {
    const s = store(task("old", { my_day: committed("2026-12-10", "1") }));
    expect(run(s, TODAY)[0]).toMatchObject({ kind: "yesterday", day: "2026-12-10" });
  });

  it("a task appears once, in the first section that takes it", () => {
    const s = store(task("x", { my_day: committed("2026-12-13", "1"), due: TODAY, created_at: "2026-12-13T10:00:00Z" }));
    expect(shape(s)).toEqual([["yesterday", ["x"]]]);
  });

  it("Later holds due today or tomorrow, by due, then list order, then task order", () => {
    const s = store(
      task("tomorrow", { due: "2026-12-15" }),
      task("in2", { due: "2026-12-16" }),
      task("b-list", { due: TODAY, list_id: "L2" }),
      task("a-low", { due: TODAY, order: "1" }),
      task("a-high", { due: TODAY, order: "5" }),
    );
    expect(shape(s)).toEqual([["later", ["a-high", "a-low", "b-list", "tomorrow"]]]);
  });

  it("Earlier holds overdue tasks, latest due first", () => {
    const s = store(task("x", { due: "2026-12-01" }), task("y", { due: "2026-12-13" }));
    expect(shape(s)).toEqual([["earlier", ["y", "x"]]]);
  });

  it("Recently added has no age limit, newest first, but leaves out tasks with a reminder from today on", () => {
    const s = store(
      task("old", { created_at: "2020-01-01T00:00:00Z" }),
      task("new", { created_at: "2026-12-13T09:00:00Z" }),
      task("due-in-2", { created_at: "2026-12-13T08:00:00Z", due: "2026-12-16" }),
      task("reminder-today", { created_at: "2026-12-13T09:00:00Z", reminder: { on: true, at: "2026-12-14T06:00:00Z" } }),
      task("reminder-past", { created_at: "2026-12-12T09:00:00Z", reminder: { on: true, at: "2026-12-14T04:00:00Z" } }),
      task("reminder-off", { created_at: "2026-12-11T09:00:00Z", reminder: { on: false, at: "2026-12-20T09:00:00Z" } }),
      task("no-created"),
    );
    // 04:00Z is 23:00 the day before in New York: before the start of today.
    expect(shape(s)).toEqual([["recent", ["new", "due-in-2", "reminder-past", "reminder-off", "old"]]]);
  });

  it("with due today in My Day, a task due today and not postponed counts as in My Day", () => {
    const s = store(task("due", { due: TODAY }), task("postponed", { due: TODAY, my_day: committed(null, null, TODAY) }));
    expect(run(s, null, true).map((x) => [x.kind, x.tasks.map((t) => t.id)])).toEqual([["later", ["postponed"]]]);
  });
});

describe("laterCatchUpDay", () => {
  it("returns Yesterday's day only when it moves the remembered one forward", () => {
    const s = store(task("x", { my_day: committed("2026-12-12") }));
    expect(laterCatchUpDay(run(s), null)).toBe("2026-12-12");
    expect(laterCatchUpDay(run(s), "2026-12-11")).toBe("2026-12-12");
    expect(laterCatchUpDay(run(s, "2026-12-12"), "2026-12-12")).toBeNull();
    expect(laterCatchUpDay(run(store()), null)).toBeNull();
  });
});

describe("sectionTitle", () => {
  const titled = (day: string) => sectionTitle({ kind: "yesterday", tasks: [], day }, TODAY, "en-US");
  it("names Yesterday by how far back its day is", () => {
    expect(titled("2026-12-13")).toBe("Yesterday");
    expect(titled("2026-12-12")).toBe("Saturday");
    expect(titled("2026-12-08")).toBe("Tuesday");
    expect(titled("2026-12-07")).toBe("Dec 7");
  });
  it("names the other sections", () => {
    expect(sectionTitle({ kind: "later", tasks: [] }, TODAY)).toBe("Later");
    expect(sectionTitle({ kind: "earlier", tasks: [] }, TODAY)).toBe("Earlier");
    expect(sectionTitle({ kind: "recent", tasks: [] }, TODAY)).toBe("Recently added");
  });
});

describe("paging", () => {
  it("starts at the section's count, 0 meaning all", () => {
    expect(startCount(12, 7)).toBe(7);
    expect(startCount(12, 0)).toBe(12);
    expect(startCount(3, 7)).toBe(3);
  });
  it("offers Show More (+5) and Show All while some are hidden, Show Fewer once past the start", () => {
    expect(pagingButtons(12, 7, null)).toEqual({ shown: 7, more: 12, all: true, fewer: false });
    expect(pagingButtons(20, 7, 12)).toEqual({ shown: 12, more: 17, all: true, fewer: true });
    expect(pagingButtons(12, 7, 12)).toEqual({ shown: 12, more: null, all: false, fewer: true });
    expect(pagingButtons(3, 7, null)).toEqual({ shown: 3, more: null, all: false, fewer: false });
    expect(pagingButtons(12, 0, null)).toEqual({ shown: 12, more: null, all: false, fewer: false });
  });
});

describe("start counts", () => {
  const prefs = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  };
  it("defaults to To Do's: all, 7, 7, 5", () => {
    expect(DEFAULT_START_COUNTS).toEqual({ yesterday: 0, later: 7, earlier: 7, recent: 5 });
    expect(readStartCounts(prefs())).toEqual(DEFAULT_START_COUNTS);
    expect(readStartCounts(null)).toEqual(DEFAULT_START_COUNTS);
  });
  it("keeps a changed count, and drops a bad one back to the default", () => {
    const p = prefs();
    writeStartCount(p, "later", 3);
    writeStartCount(p, "recent", 0);
    expect(readStartCounts(p)).toEqual({ yesterday: 0, later: 3, earlier: 7, recent: 0 });
    p.setItem("potem.suggestion_counts", "{not json");
    expect(readStartCounts(p)).toEqual(DEFAULT_START_COUNTS);
    p.setItem("potem.suggestion_counts", JSON.stringify({ later: -2, earlier: 2.5, recent: "x" }));
    expect(readStartCounts(p)).toEqual(DEFAULT_START_COUNTS);
  });
});
