import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FeedChange, FeedList, FeedListGroup, FeedTask } from "../sync/feed.ts";
import type { Mutation } from "../sync/mutation.ts";
import type { Outbox } from "../sync/outbox.ts";
import { MirrorStore } from "../sync/store.ts";
import { createEdits, defaultListId } from "./edits.ts";
import { todayIn } from "./loader.ts";
import type { Route } from "./route.ts";

// 04:30 UTC on Nov 27 is still Nov 26 in New York: "today" must be the
// owner's date (the server's zone), not the device's or UTC's.
const NOW = new Date("2026-11-27T04:30:00Z");
const ZONE = "America/New_York";
const OWNER_TODAY = "2026-11-26";
const loader = { today: (now = new Date()) => todayIn(ZONE, now) };

function taskData(over: Partial<FeedTask> = {}): FeedTask {
  return {
    list_id: "L1", title: "T", status: "notStarted", body: null, importance: "normal", categories: [],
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

/** Records what is enqueued; nothing is sent. */
function fakeOutbox() {
  const sent: Array<Omit<Mutation, "id" | "at">> = [];
  const outbox: Pick<Outbox, "enqueue"> = {
    enqueue(m) {
      sent.push(m);
      return { ...m, id: `m${sent.length}`, at: NOW.toISOString() };
    },
  };
  return { outbox, sent };
}

const group = (id: string, over: Partial<FeedListGroup> = {}): FeedChange => ({
  kind: "list_group", id, seq: ++seq, deleted: false, data: { name: id, sort_key: null, ...over },
});

function setup(...extra: FeedChange[]) {
  const store = new MirrorStore();
  store.applyPage([
    list("L1", { name: "Errands" }),
    list("DEF", { name: "Tasks", wellknown: "defaultList" }),
    task("t1"),
    task("t-text", { body: { type: "text", content: "old" } }),
    task("t-html", { body: { type: "html", content: "<p>flagged</p>" } }),
    task("t-step", { steps: [{ id: "s1", title: "Step", checked: false, checked_at: null, created_at: null, order: null }] }),
    ...extra,
  ]);
  const { outbox, sent } = fakeOutbox();
  let n = 0;
  const refusedNotes: [string, string][] = [];
  const edits = createEdits(outbox, store, loader, {
    newSid: () => `new-${++n}`,
    onNoteRefused: (sid, text) => refusedNotes.push([sid, text]),
  });
  return { store, sent, edits, refusedNotes };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("defaultListId", () => {
  it("is the list whose wellknown is defaultList", () => {
    expect(defaultListId(setup().store)).toBe("DEF");
  });
  it("is null before the lists load", () => {
    expect(defaultListId(new MirrorStore())).toBeNull();
  });
});

describe("addTask", () => {
  const smart = (l: "my_day" | "important" | "planned" | "all" | "completed"): Route => ({ view: "smart", list: l });

  it("in a regular list, creates the task in that list", () => {
    const { edits, sent } = setup();
    expect(edits.addTask("Buy milk", { view: "list", id: "L1" })).toBe("new-1");
    expect(sent).toEqual([{ op: "task.create", sid: "new-1", fields: { list_id: "L1", title: "Buy milk" } }]);
  });

  it("in Important, creates it in the default list with importance high", () => {
    const { edits, sent } = setup();
    edits.addTask("Call", smart("important"));
    expect(sent).toEqual([
      { op: "task.create", sid: "new-1", fields: { list_id: "DEF", title: "Call", importance: "high" } },
    ]);
  });

  it("in Planned, creates it due today in the owner's zone", () => {
    const { edits, sent } = setup();
    edits.addTask("Call", smart("planned"));
    expect(sent).toEqual([
      { op: "task.create", sid: "new-1", fields: { list_id: "DEF", title: "Call", due: OWNER_TODAY } },
    ]);
  });

  it("in My Day, creates it and then adds the same sid to My Day", () => {
    const { edits, sent } = setup();
    edits.addTask("Call", smart("my_day"));
    expect(sent).toEqual([
      { op: "task.create", sid: "new-1", fields: { list_id: "DEF", title: "Call" } },
      { op: "myday.add", sid: "new-1" },
    ]);
  });

  it.each(["all", "completed"] as const)("in %s, creates it in the default list with nothing extra", (l) => {
    const { edits, sent } = setup();
    edits.addTask("Call", smart(l));
    expect(sent).toEqual([{ op: "task.create", sid: "new-1", fields: { list_id: "DEF", title: "Call" } }]);
  });

  it("from search, creates it in the default list", () => {
    const { edits, sent } = setup();
    edits.addTask("Call", { view: "search", q: "x", all: false, includeCompleted: true });
    expect(sent).toEqual([{ op: "task.create", sid: "new-1", fields: { list_id: "DEF", title: "Call" } }]);
  });

  it("trims the title", () => {
    const { edits, sent } = setup();
    edits.addTask("  Call  ", { view: "list", id: "L1" });
    expect(sent[0]!.fields).toEqual({ list_id: "L1", title: "Call" });
  });

  it("ignores a blank title", () => {
    const { edits, sent } = setup();
    expect(edits.addTask("   ", smart("my_day"))).toBeNull();
    expect(edits.addTask("", { view: "list", id: "L1" })).toBeNull();
    expect(sent).toEqual([]);
  });

  it("throws, sending nothing, when a smart list needs the default list and there is none", () => {
    const store = new MirrorStore();
    const { outbox, sent } = fakeOutbox();
    const edits = createEdits(outbox, store, loader, { newSid: () => "x" });
    expect(() => edits.addTask("Call", smart("all"))).toThrow(/default list/);
    expect(sent).toEqual([]);
  });

  it("gives each new task its own sid", () => {
    const { edits, sent } = setup();
    edits.addTask("A", { view: "list", id: "L1" });
    edits.addTask("B", { view: "list", id: "L1" });
    expect(sent.map((m) => m.sid)).toEqual(["new-1", "new-2"]);
  });
});

describe("task edits", () => {
  it("setCompleted sends status completed without completed_at, and notStarted to undo", () => {
    const { edits, sent } = setup();
    edits.setCompleted("t1", true);
    edits.setCompleted("t1", false);
    expect(sent).toEqual([
      { op: "task.update", sid: "t1", fields: { status: "completed" } },
      { op: "task.update", sid: "t1", fields: { status: "notStarted" } },
    ]);
  });

  it("setImportant sends importance high or normal", () => {
    const { edits, sent } = setup();
    edits.setImportant("t1", true);
    edits.setImportant("t1", false);
    expect(sent).toEqual([
      { op: "task.update", sid: "t1", fields: { importance: "high" } },
      { op: "task.update", sid: "t1", fields: { importance: "normal" } },
    ]);
  });

  it("rename sends the trimmed title", () => {
    const { edits, sent } = setup();
    edits.rename("t1", " New name ");
    expect(sent).toEqual([{ op: "task.update", sid: "t1", fields: { title: "New name" } }]);
  });

  it("rename with a blank title does nothing", () => {
    const { edits, sent } = setup();
    edits.rename("t1", "  ");
    expect(sent).toEqual([]);
  });

  it("setNotes sends a text body, on a text body or an empty one", () => {
    const { edits, sent } = setup();
    edits.setNotes("t-text", "new note");
    edits.setNotes("t1", "first note");
    expect(sent).toEqual([
      { op: "task.update", sid: "t-text", fields: { body: { type: "text", content: "new note" } } },
      { op: "task.update", sid: "t1", fields: { body: { type: "text", content: "first note" } } },
    ]);
  });

  it("setNotes on an HTML body sends nothing and reports the typed text instead of throwing", () => {
    const { edits, sent, refusedNotes } = setup();
    expect(() => edits.setNotes("t-html", "flattened")).not.toThrow();
    expect(sent).toEqual([]);
    expect(refusedNotes).toEqual([["t-html", "flattened"]]);
  });

  it("setNotes on a body of a type it doesn't know, or a task that's gone, reports the text and sends nothing", () => {
    const { edits, sent, refusedNotes } = setup(task("t-rtf", { body: { type: "rtf", content: "x" } }));
    edits.setNotes("t-rtf", "typed");
    edits.setNotes("missing", "typed too");
    expect(sent).toEqual([]);
    expect(refusedNotes).toEqual([
      ["t-rtf", "typed"],
      ["missing", "typed too"],
    ]);
  });

  it("setDue sends a bare date, or null to clear", () => {
    const { edits, sent } = setup();
    edits.setDue("t1", "2026-12-01");
    edits.setDue("t1", null);
    expect(sent).toEqual([
      { op: "task.update", sid: "t1", fields: { due: "2026-12-01" } },
      { op: "task.update", sid: "t1", fields: { due: null } },
    ]);
  });

  it("setReminder sends the feed's reminder shape: on with an instant, or off with none", () => {
    const { edits, sent } = setup();
    edits.setReminder("t1", "2026-11-27T14:00:00.000Z");
    edits.setReminder("t1", null);
    expect(sent).toEqual([
      { op: "task.update", sid: "t1", fields: { reminder: { on: true, at: "2026-11-27T14:00:00.000Z" } } },
      { op: "task.update", sid: "t1", fields: { reminder: { on: false, at: null } } },
    ]);
  });

  it("setRepeat on a task with a due date sends the recurrence from that date", () => {
    const { edits, sent } = setup(task("t2", { due: "2026-11-25" }));
    edits.setRepeat("t2", { every: 1, unit: "day" });
    expect(sent).toEqual([
      {
        op: "task.update", sid: "t2",
        fields: {
          recurrence: {
            pattern: { interval: 1, firstDayOfWeek: "sunday", type: "daily" },
            range: { type: "noEnd", startDate: "2026-11-25" },
          },
        },
      },
    ]);
  });

  it("setRepeat on a task with no due date also sends the owner's today", () => {
    const { edits, sent } = setup();
    edits.setRepeat("t1", { every: 1, unit: "month" });
    expect(sent).toEqual([
      {
        op: "task.update", sid: "t1",
        fields: {
          due: OWNER_TODAY,
          recurrence: {
            pattern: { interval: 1, firstDayOfWeek: "sunday", type: "absoluteMonthly", dayOfMonth: 26 },
            range: { type: "noEnd", startDate: OWNER_TODAY },
          },
        },
      },
    ]);
  });

  it("setRepeat null sends recurrence null", () => {
    const { edits, sent } = setup();
    edits.setRepeat("t1", null);
    expect(sent).toEqual([{ op: "task.update", sid: "t1", fields: { recurrence: null } }]);
  });

  it("setMyDay sends myday.add or myday.remove, with no fields", () => {
    const { edits, sent } = setup();
    edits.setMyDay("t1", true);
    edits.setMyDay("t1", false);
    expect(sent).toEqual([
      { op: "myday.add", sid: "t1" },
      { op: "myday.remove", sid: "t1" },
    ]);
  });

  describe("setMyDay(off) and postponed_day", () => {
    const todayLoader = { today: () => OWNER_TODAY };
    function removal(due: string | null, status: FeedTask["status"], dueToday: boolean) {
      const store = new MirrorStore();
      store.applyPage([list("L1"), task("t", { due, status, completed_at: status === "completed" ? OWNER_TODAY : null })]);
      const { outbox, sent } = fakeOutbox();
      createEdits(outbox, store, todayLoader, { myDayDueToday: () => dueToday }).setMyDay("t", false);
      return sent;
    }
    it("sends postponed_day: today for an open task due today when the server takes it", () => {
      expect(removal(OWNER_TODAY, "notStarted", true)).toEqual([
        { op: "myday.remove", sid: "t", fields: { postponed_day: OWNER_TODAY } },
      ]);
    });
    it("sends nothing extra without the capability", () => {
      expect(removal(OWNER_TODAY, "notStarted", false)).toEqual([{ op: "myday.remove", sid: "t" }]);
    });
    it("sends nothing extra for a task not due today, undated, or completed", () => {
      expect(removal("2026-11-27", "notStarted", true)).toEqual([{ op: "myday.remove", sid: "t" }]);
      expect(removal(null, "notStarted", true)).toEqual([{ op: "myday.remove", sid: "t" }]);
      expect(removal(OWNER_TODAY, "completed", true)).toEqual([{ op: "myday.remove", sid: "t" }]);
    });
  });

  it("move sends task.move with the list id", () => {
    const { edits, sent } = setup();
    edits.move("t1", "DEF");
    expect(sent).toEqual([{ op: "task.move", sid: "t1", fields: { list_id: "DEF" } }]);
  });

  it("remove sends task.delete", () => {
    const { edits, sent } = setup();
    edits.remove("t1");
    expect(sent).toEqual([{ op: "task.delete", sid: "t1" }]);
  });
});

describe("step edits", () => {
  it("addStep creates an unchecked step on the task with a new sid", () => {
    const { edits, sent } = setup();
    expect(edits.addStep("t-step", " Pack ")).toBe("new-1");
    expect(sent).toEqual([
      { op: "step.create", sid: "new-1", fields: { task_id: "t-step", title: "Pack", checked: false } },
    ]);
  });

  it("addStep with a blank title does nothing", () => {
    const { edits, sent } = setup();
    expect(edits.addStep("t-step", " ")).toBeNull();
    expect(sent).toEqual([]);
  });

  it("setStepChecked sends checked", () => {
    const { edits, sent } = setup();
    edits.setStepChecked("s1", true);
    edits.setStepChecked("s1", false);
    expect(sent).toEqual([
      { op: "step.update", sid: "s1", fields: { checked: true } },
      { op: "step.update", sid: "s1", fields: { checked: false } },
    ]);
  });

  it("renameStep sends the trimmed title; a blank one does nothing", () => {
    const { edits, sent } = setup();
    edits.renameStep("s1", " Unpack ");
    edits.renameStep("s1", "");
    expect(sent).toEqual([{ op: "step.update", sid: "s1", fields: { title: "Unpack" } }]);
  });

  it("removeStep sends step.delete", () => {
    const { edits, sent } = setup();
    edits.removeStep("s1");
    expect(sent).toEqual([{ op: "step.delete", sid: "s1" }]);
  });

  it("removeAttachment sends attachment.delete with only the file's sid", () => {
    const { edits, sent } = setup();
    edits.removeAttachment("f1");
    expect(sent).toEqual([{ op: "attachment.delete", sid: "f1" }]);
  });
});

// Later keys sit nearer the top.
const K3 = "2026-01-03T00:00:00.0000000Z";
const K2 = "2026-01-02T00:00:00.0000000Z";
const K1 = "2026-01-01T00:00:00.0000000Z";
const step = (id: string, order: string | null) => ({
  id, title: id, checked: false, checked_at: null, created_at: null, order,
});

// Sidebar: DEF, then A (K3), group G (K2) holding X (K3) and Y (K1), then B (K1), and a reference list R.
function arranged(canArrange = true) {
  const store = new MirrorStore();
  store.applyPage([
    list("DEF", { name: "Tasks", wellknown: "defaultList" }),
    list("A", { name: "A", sort_key: K3 }),
    group("G", { name: "G", sort_key: K2 }),
    list("X", { name: "X", group_id: "G", sort_key: K3 }),
    list("Y", { name: "Y", group_id: "G", sort_key: K1 }),
    list("B", { name: "B", sort_key: K1 }),
    list("R", { name: "R", sync: "reference", sort_key: K1 }),
    task("ta", { list_id: "A", order: K3, my_day: { committed_day: "d", committed_order: K1, postponed_day: null } }),
    task("tb", { list_id: "A", order: K2, my_day: { committed_day: "d", committed_order: K2, postponed_day: null } }),
    task("tc", { list_id: "A", order: K1, my_day: { committed_day: "d", committed_order: K3, postponed_day: null } }),
    task("tp", { list_id: "A", steps: [step("p1", K3), step("p2", K2), step("p3", K1)] }),
  ]);
  const { outbox, sent } = fakeOutbox();
  let n = 0;
  const edits = createEdits(outbox, store, loader, { newSid: () => `new-${++n}`, canArrangeLists: () => canArrange });
  return { store, sent, edits };
}

describe("createList", () => {
  it("sends list.create with the trimmed name", () => {
    const { edits, sent } = arranged();
    expect(edits.createList("  Home  ")).toBe("new-1");
    expect(sent).toEqual([{ op: "list.create", sid: "new-1", fields: { name: "Home" } }]);
  });
  it("ignores a blank name", () => {
    const { edits, sent } = arranged();
    expect(edits.createList("  ")).toBeNull();
    expect(sent).toEqual([]);
  });
  it("in a group adds the group, then the top of it", () => {
    const { edits, sent } = arranged();
    edits.createList("Home", "G");
    expect(sent).toEqual([
      { op: "list.create", sid: "new-1", fields: { name: "Home" } },
      { op: "list.update", sid: "new-1", fields: { group_id: "G" } },
      { op: "list.reorder", sid: "new-1", position: { top: true } },
    ]);
  });
  it("makes only the list when lists can't be arranged", () => {
    const { edits, sent } = arranged(false);
    edits.createList("Home", "G");
    expect(sent).toEqual([{ op: "list.create", sid: "new-1", fields: { name: "Home" } }]);
  });
});

describe("renameList and deleteList", () => {
  it("renames with the trimmed name", () => {
    const { edits, sent } = arranged();
    edits.renameList("A", " Alpha ");
    expect(sent).toEqual([{ op: "list.update", sid: "A", fields: { name: "Alpha" } }]);
  });
  it("refuses the default list, a blank name and an unchanged name", () => {
    const { edits, sent } = arranged();
    edits.renameList("DEF", "Other");
    edits.renameList("A", "  ");
    edits.renameList("A", "A");
    expect(sent).toEqual([]);
  });
  it("deletes a list, but not the default list", () => {
    const { edits, sent } = arranged();
    edits.deleteList("DEF");
    edits.deleteList("A");
    expect(sent).toEqual([{ op: "list.delete", sid: "A" }]);
  });
  it("work without the arrange capability", () => {
    const { edits, sent } = arranged(false);
    edits.renameList("A", "Alpha");
    edits.deleteList("B");
    expect(sent.map((m) => m.op)).toEqual(["list.update", "list.delete"]);
  });
});

describe("groups", () => {
  it("createGroup sends the name and the top", () => {
    const { edits, sent } = arranged();
    expect(edits.createGroup(" Work ")).toBe("new-1");
    expect(sent).toEqual([{ op: "list_group.create", sid: "new-1", fields: { name: "Work" }, position: { top: true } }]);
  });
  it("createGroup ignores a blank name", () => {
    const { edits, sent } = arranged();
    expect(edits.createGroup(" ")).toBeNull();
    expect(sent).toEqual([]);
  });
  it("renameGroup sends the trimmed name; blank and unchanged send nothing", () => {
    const { edits, sent } = arranged();
    edits.renameGroup("G", " Team ");
    edits.renameGroup("G", " ");
    edits.renameGroup("G", "G");
    expect(sent).toEqual([{ op: "list_group.update", sid: "G", fields: { name: "Team" } }]);
  });
  it("deleteGroup sends list_group.delete", () => {
    const { edits, sent } = arranged();
    edits.deleteGroup("G");
    expect(sent).toEqual([{ op: "list_group.delete", sid: "G" }]);
  });
  it("every group action is a no-op without the arrange capability", () => {
    const { edits, sent } = arranged(false);
    expect(edits.createGroup("Work")).toBeNull();
    edits.renameGroup("G", "Team");
    edits.deleteGroup("G");
    edits.placeGroup("G", 0, ["A", "B"]);
    expect(sent).toEqual([]);
  });
});

describe("placeList", () => {
  it("drops at the top of a container", () => {
    const { edits, sent } = arranged();
    edits.placeList("B", { groupId: null, index: 0, shown: ["A", "G"] });
    expect(sent).toEqual([{ op: "list.reorder", sid: "B", position: { top: true } }]);
  });
  it("drops after the entry above it", () => {
    const { edits, sent } = arranged();
    edits.placeList("B", { groupId: null, index: 1, shown: ["A", "G"] });
    expect(sent).toEqual([{ op: "list.reorder", sid: "B", position: { after: "A" } }]);
  });
  it("drops at the end after the last entry", () => {
    const { edits, sent } = arranged();
    edits.placeList("A", { groupId: null, index: 2, shown: ["G", "B"] });
    expect(sent).toEqual([{ op: "list.reorder", sid: "A", position: { after: "B" } }]);
  });
  it("moves a list into a group: the group first, then the reorder", () => {
    const { edits, sent } = arranged();
    edits.placeList("B", { groupId: "G", index: 1, shown: ["X", "Y"] });
    expect(sent).toEqual([
      { op: "list.update", sid: "B", fields: { group_id: "G" } },
      { op: "list.reorder", sid: "B", position: { after: "X" } },
    ]);
  });
  it("moves a list out of a group: group_id null, then the reorder", () => {
    const { edits, sent } = arranged();
    edits.placeList("X", { groupId: null, index: 0, shown: ["A", "G", "B"] });
    expect(sent).toEqual([
      { op: "list.update", sid: "X", fields: { group_id: null } },
      { op: "list.reorder", sid: "X", position: { top: true } },
    ]);
  });
  it("sends the reorder after a group change even when the index matches the old one", () => {
    const { edits, sent } = arranged();
    edits.placeList("A", { groupId: "G", index: 0, shown: ["X", "Y"] });
    expect(sent.map((m) => m.op)).toEqual(["list.update", "list.reorder"]);
  });
  it("sends nothing for a drop that leaves it in place", () => {
    const { edits, sent } = arranged();
    edits.placeList("A", { groupId: null, index: 0, shown: ["G", "B"] });
    edits.placeList("X", { groupId: "G", index: 0, shown: ["Y"] });
    edits.placeList("Y", { groupId: "G", index: 1, shown: ["X"] });
    expect(sent).toEqual([]);
  });
  it("refuses the default list and a reference list", () => {
    const { edits, sent } = arranged();
    edits.placeList("DEF", { groupId: null, index: 1, shown: ["A", "G", "B"] });
    edits.placeList("R", { groupId: null, index: 0, shown: ["A", "G", "B"] });
    expect(sent).toEqual([]);
  });
  it("does nothing without the arrange capability", () => {
    const { edits, sent } = arranged(false);
    edits.placeList("B", { groupId: null, index: 0, shown: ["A", "G"] });
    expect(sent).toEqual([]);
  });
});

describe("placeGroup", () => {
  it("drops at the top and after a neighbour", () => {
    const { edits, sent } = arranged();
    edits.placeGroup("G", 0, ["A", "B"]);
    edits.placeGroup("G", 2, ["A", "B"]);
    expect(sent).toEqual([
      { op: "list_group.reorder", sid: "G", position: { top: true } },
      { op: "list_group.reorder", sid: "G", position: { after: "B" } },
    ]);
  });
  it("sends nothing for a drop where it already is", () => {
    const { edits, sent } = arranged();
    edits.placeGroup("G", 1, ["A", "B"]);
    expect(sent).toEqual([]);
  });
});

describe("reorderTask", () => {
  it("sends task.reorder at the top or after the task above", () => {
    const { edits, sent } = arranged();
    edits.reorderTask("tc", 0, ["ta", "tb"], false);
    edits.reorderTask("tc", 1, ["ta", "tb"], false);
    expect(sent).toEqual([
      { op: "task.reorder", sid: "tc", position: { top: true } },
      { op: "task.reorder", sid: "tc", position: { after: "ta" } },
    ]);
  });
  it("sends nothing for a drop where it already is", () => {
    const { edits, sent } = arranged();
    edits.reorderTask("tc", 2, ["ta", "tb"], false);
    edits.reorderTask("ta", 0, ["tb", "tc"], false);
    edits.reorderTask("tb", 1, ["ta", "tc"], false);
    expect(sent).toEqual([]);
  });
  it("in My Day sends myday.reorder, judged by the My Day order", () => {
    const { edits, sent } = arranged();
    // My Day order: tc (K3), tb (K2), ta (K1).
    edits.reorderTask("ta", 0, ["tc", "tb"], true);
    edits.reorderTask("ta", 2, ["tc", "tb"], true);
    expect(sent).toEqual([{ op: "myday.reorder", sid: "ta", position: { top: true } }]);
  });
});

describe("reorderStep", () => {
  it("sends step.reorder at the top or after the step above", () => {
    const { edits, sent } = arranged();
    edits.reorderStep("p3", 0, ["p1", "p2"]);
    edits.reorderStep("p3", 1, ["p1", "p2"]);
    expect(sent).toEqual([
      { op: "step.reorder", sid: "p3", position: { top: true } },
      { op: "step.reorder", sid: "p3", position: { after: "p1" } },
    ]);
  });
  it("sends nothing for a drop where it already is", () => {
    const { edits, sent } = arranged();
    edits.reorderStep("p3", 2, ["p1", "p2"]);
    edits.reorderStep("p1", 0, ["p2", "p3"]);
    expect(sent).toEqual([]);
  });
});

describe("fallbacks", () => {
  it("reorderTask sends when the task has no order key", () => {
    const { edits, sent, store } = arranged();
    store.applyPage([task("tn", { list_id: "A", order: null })]);
    edits.reorderTask("tn", 0, ["ta", "tb", "tc"], false);
    expect(sent).toEqual([{ op: "task.reorder", sid: "tn", position: { top: true } }]);
  });
  it("reorderTask sends when a neighbour's key ties with the task's", () => {
    const { edits, sent, store } = arranged();
    store.applyPage([task("td", { list_id: "A", order: K2 })]);
    edits.reorderTask("td", 2, ["ta", "tb", "tc"], false);
    expect(sent).toEqual([{ op: "task.reorder", sid: "td", position: { after: "tb" } }]);
  });
  it("reorderStep sends for a step that isn't in the store", () => {
    const { edits, sent } = arranged();
    edits.reorderStep("gone", 0, ["p1"]);
    expect(sent).toEqual([{ op: "step.reorder", sid: "gone", position: { top: true } }]);
  });
  it("an index past the end drops after the last entry", () => {
    const { edits, sent } = arranged();
    edits.reorderTask("ta", 9, ["tb", "tc"], false);
    edits.placeList("A", { groupId: null, index: 9, shown: ["G", "B"] });
    edits.placeGroup("G", 9, ["A", "B"]);
    edits.reorderStep("p1", 9, ["p2", "p3"]);
    expect(sent).toEqual([
      { op: "task.reorder", sid: "ta", position: { after: "tc" } },
      { op: "list.reorder", sid: "A", position: { after: "B" } },
      { op: "list_group.reorder", sid: "G", position: { after: "B" } },
      { op: "step.reorder", sid: "p1", position: { after: "p3" } },
    ]);
  });
  it("a negative index drops at the top", () => {
    const { edits, sent } = arranged();
    edits.reorderTask("tc", -1, ["ta", "tb"], false);
    expect(sent).toEqual([{ op: "task.reorder", sid: "tc", position: { top: true } }]);
  });
});
