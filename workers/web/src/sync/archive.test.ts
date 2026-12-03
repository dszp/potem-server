import { describe, expect, it } from "vitest";
import { archiveParts, buildArchive, type ArchiveOptions } from "./archive";
import type { FeedAppSettings, FeedChange, FeedList, FeedTask, FeedThemeImage } from "./feed";
import type { Mutation, Op } from "./mutation";
import { MirrorStore } from "./store";

function taskData(over: Partial<FeedTask> = {}): FeedTask {
  return {
    list_id: "L1",
    title: "T",
    status: "notStarted",
    body: null,
    importance: "normal",
    categories: [],
    due: null,
    start: null,
    reminder: { on: false, at: null },
    completed_at: null,
    recurrence: null,
    created_at: "2026-11-01T10:00:00Z",
    modified_at: "2026-11-02T10:00:00Z",
    order: "2026-11-01T10:00:00.0000000Z",
    my_day: { committed_day: null, committed_order: null, postponed_day: null },
    subresources_complete: true,
    steps: [],
    links: [],
    attachments: [],
    source: null,
    ...over,
  };
}
function listData(over: Partial<FeedList> = {}): FeedList {
  return {
    name: "L",
    sync: "todo",
    wellknown: null,
    is_owner: true,
    is_shared: false,
    group_id: null,
    sort_key: "2026-10-01T00:00:00.0000000Z",
    theme: { color: null, background: null },
    image_id: null,
    image_style: null,
    ...over,
  };
}
const IMAGE: FeedThemeImage = { content_type: "image/jpeg", size: 3, width: 2, height: 1, brightness: 0.4, created_at: "2026-11-01T10:00:00.000Z" };
const SETTINGS: FeedAppSettings = {
  smart_lists: {
    my_day: { color: "dark_teal", image_id: "img1", image_style: null },
    important: null,
    planned: null,
    all: null,
    completed: null,
  },
};

let seq = 0;
const task = (id: string, over: Partial<FeedTask> = {}): FeedChange => ({ kind: "task", id, seq: ++seq, deleted: false, data: taskData(over), field_clock: {} });
const list = (id: string, over: Partial<FeedList> = {}): FeedChange => ({ kind: "list", id, seq: ++seq, deleted: false, data: listData(over) });
const group = (id: string, name: string, sort_key: string | null): FeedChange => ({ kind: "list_group", id, seq: ++seq, deleted: false, data: { name, sort_key } });
let mid = 0;
const mut = (op: Op, sid: string, fields?: Record<string, unknown>): Mutation => ({
  id: `m${++mid}`, at: "2026-11-27T12:00:00.000Z", op, sid, ...(fields ? { fields } : {}),
});

const NOW = new Date("2026-11-28T08:05:32.033Z");
const OPTS: ArchiveOptions = { now: NOW, app: "Potem Web", source: { kind: "server" } };
const build = (s: MirrorStore, o: ArchiveOptions = OPTS) => buildArchive(s, o).archive;

describe("buildArchive", () => {
  it("writes the potem-tasks header, with exported_at in UTC with milliseconds", () => {
    const a = build(new MirrorStore(), OPTS);
    expect(a).toEqual({
      format: "potem-tasks",
      version: 1,
      exported_at: "2026-11-28T08:05:32.033Z",
      app: "Potem Web",
      source: { kind: "server" },
      groups: [],
      lists: [],
      tasks: [],
      // The Apple decoder requires the key: an account without settings gives {}.
      smart_lists: {},
      pictures: [],
    });
  });

  it("passes server and source through", () => {
    const a = build(new MirrorStore(), { ...OPTS, source: { kind: "server", server: "https://todo.example.com" } });
    expect(a.source).toEqual({ kind: "server", server: "https://todo.example.com" });
  });

  it("gives each list and task its feed record as data, unchanged and without the id", () => {
    const s = new MirrorStore();
    const attachments = [{ id: "a1", name: "Plan.pdf", size: 1234, content_type: "application/pdf" }];
    const steps = [{ id: "s1", title: "Step", checked: false, checked_at: null, created_at: "2026-11-01T10:00:00Z", order: "2026-11-03T00:00:00.0000000Z" }];
    s.applyPage([list("L1", { name: "Errands" }), task("t1", { title: "Buy milk", attachments, steps })]);
    const a = build(s, OPTS);
    expect(a.lists).toEqual([{ sid: "L1", data: listData({ name: "Errands" }) }]);
    expect(a.tasks).toEqual([{ sid: "t1", data: taskData({ title: "Buy milk", attachments, steps }) }]);
  });

  // The Apple decoder requires a string for these three; the feed allows null.
  // One null would make the whole file fail to import, so it is written as "".
  it("writes a null list name, step title or attachment name as an empty string", () => {
    const s = new MirrorStore();
    const steps = [{ id: "s1", title: null, checked: false, checked_at: null, created_at: null, order: null }];
    const attachments = [{ id: "a1", name: null, size: null, content_type: null }];
    s.applyPage([list("L1", { name: null }), task("t1", { steps, attachments })]);
    const a = build(s, OPTS);
    expect(a.lists[0].data.name).toBe("");
    expect(a.tasks[0].data.steps[0].title).toBe("");
    expect(a.tasks[0].data.attachments[0].name).toBe("");
    expect(s.tasks()[0].steps[0].title).toBeNull();
  });

  it("writes groups as sid, name and sort_key", () => {
    const s = new MirrorStore();
    s.applyPage([group("g1", "Home", "2026-10-05T00:00:00.0000000Z")]);
    expect(build(s, OPTS).groups).toEqual([{ sid: "g1", name: "Home", sort_key: "2026-10-05T00:00:00.0000000Z" }]);
  });

  it("includes pending edits: what the person sees, not only what the server has", () => {
    const s = new MirrorStore();
    s.applyPage([list("L1"), list("L2", { name: "Old" }), task("t1", { title: "Before" }), task("t2", { list_id: "L2" })]);
    s.setPending(
      [
        mut("task.update", "t1", { title: "After" }),
        mut("task.create", "n1", { title: "New", list_id: "L1" }),
        mut("list.delete", "L2"),
      ],
      { today: "2026-11-28", defaultListId: "L1" },
    );
    const a = build(s, OPTS);
    expect(a.lists.map((l) => l.sid)).toEqual(["L1"]);
    expect(a.tasks.map((t) => [t.sid, t.data.title])).toEqual([
      ["t1", "After"],
      ["n1", "New"],
    ]);
  });

  it("lists tasks oldest first, a task without created_at first, as the Apple app does", () => {
    const s = new MirrorStore();
    s.applyPage([
      task("t2", { created_at: "2026-11-05T00:00:00Z" }),
      task("t1", { created_at: "2026-11-01T00:00:00Z" }),
      task("t0", { created_at: null }),
    ]);
    expect(build(s, OPTS).tasks.map((t) => t.sid)).toEqual(["t0", "t1", "t2"]);
  });

  it("takes the smart lists' themes from app settings, keyed by name", () => {
    const s = new MirrorStore();
    s.applyPage([{ kind: "app_settings", id: "set1", seq: ++seq, deleted: false, data: SETTINGS }]);
    expect(build(s, OPTS).smart_lists).toEqual(SETTINGS.smart_lists);
  });

  it("lists each theme image with its info; the bytes go in when the file is written", () => {
    const s = new MirrorStore();
    s.applyPage([
      { kind: "theme_image", id: "img1", seq: ++seq, deleted: false, data: IMAGE },
      { kind: "theme_image", id: "img2", seq: ++seq, deleted: false, data: IMAGE },
    ]);
    expect(build(s).pictures).toEqual([
      { id: "img1", info: IMAGE },
      { id: "img2", info: IMAGE },
    ]);
  });

  // TaskData requires list_id: a task without one would make the Apple decoder refuse the whole file.
  it("puts a task with no list into the default list", () => {
    const s = new MirrorStore();
    s.applyPage([list("D", { wellknown: "defaultList", sort_key: null }), task("t1", { list_id: null })]);
    const { archive, tasksLeftOut } = buildArchive(s, OPTS);
    expect(archive.tasks.map((t) => [t.sid, t.data.list_id])).toEqual([["t1", "D"]]);
    expect(tasksLeftOut).toBe(0);
    expect(s.tasks()[0]!.list_id).toBeNull();
  });

  it("leaves out a task with no list when there is no default list, and counts it", () => {
    const s = new MirrorStore();
    s.applyPage([list("L1"), task("t1", { list_id: null }), task("t2")]);
    const { archive, tasksLeftOut } = buildArchive(s, OPTS);
    expect(archive.tasks.map((t) => t.sid)).toEqual(["t2"]);
    expect(tasksLeftOut).toBe(1);
  });

  it("keeps every sort key when every list and group has one", () => {
    const s = new MirrorStore();
    s.applyPage([
      list("D", { wellknown: "defaultList", sort_key: null }),
      list("L1", { sort_key: "2026-10-01T00:00:00.0000000Z" }),
      group("g1", "G", "2026-10-02T00:00:00.0000000Z"),
      list("L2", { group_id: "g1", sort_key: "2026-10-03T00:00:00.0000000Z" }),
    ]);
    const a = build(s, OPTS);
    expect(a.lists.map((l) => [l.sid, l.data.sort_key])).toEqual([
      ["D", null],
      ["L1", "2026-10-01T00:00:00.0000000Z"],
      ["L2", "2026-10-03T00:00:00.0000000Z"],
    ]);
    expect(a.groups[0]!.sort_key).toBe("2026-10-02T00:00:00.0000000Z");
  });

  it("gives every member of a container with a keyless list keys in the sidebar's order, as the Apple app's fillSortKeys does", () => {
    // A server without Substrate sends lists with no sort_key; the sidebar
    // shows those by name, which a reader of the file wouldn't repeat.
    const s = new MirrorStore();
    s.applyPage([
      list("D", { wellknown: "defaultList", sort_key: null }),
      list("Lb", { name: "Beta", sort_key: null }),
      list("La", { name: "Alpha", sort_key: null }),
      list("Lk", { name: "Keyed", sort_key: "2027-01-01T00:00:00.0000000Z" }),
      group("g1", "Group", "2026-10-02T00:00:00.0000000Z"),
      // The group's own members are a container of their own, keyed already.
      list("Lg", { group_id: "g1", sort_key: "2026-10-03T00:00:00.0000000Z" }),
      // Reference lists are another; this one is keyless.
      list("R1", { name: "Archive", sync: "reference", sort_key: null }),
    ]);
    const a = build(s, OPTS);
    const key = (sid: string) => {
      const l = a.lists.find((x) => x.sid === sid);
      return l !== undefined ? l.data.sort_key : a.groups.find((g) => g.sid === sid)?.sort_key;
    };
    // The top: Keyed (latest key), Group, then Alpha and Beta by name. The
    // top key is the later of now and the latest key there; one second apart.
    expect(["Lk", "g1", "La", "Lb"].map(key)).toEqual([
      "2027-01-01T00:00:00.0000000Z",
      "2026-12-31T23:59:59.0000000Z",
      "2026-12-31T23:59:58.0000000Z",
      "2026-12-31T23:59:57.0000000Z",
    ]);
    expect(key("Lg")).toBe("2026-10-03T00:00:00.0000000Z");
    expect(key("R1")).toBe("2026-11-28T08:05:32.0330000Z");
    // The default list keeps its null key.
    expect(key("D")).toBeNull();
  });

  it("doesn't change the store's own records when it fills keys", () => {
    const s = new MirrorStore();
    s.applyPage([list("La", { sort_key: null })]);
    build(s, OPTS);
    expect(s.lists()[0]!.sort_key).toBeNull();
  });

  it("survives a JSON round trip unchanged", () => {
    const s = new MirrorStore();
    s.applyPage([list("L1"), task("t1"), { kind: "theme_image", id: "img1", seq: ++seq, deleted: false, data: IMAGE }]);
    const a = build(s);
    expect(JSON.parse(JSON.stringify(a))).toEqual(a);
  });
});

describe("archiveParts", () => {
  const withImages = () => {
    const s = new MirrorStore();
    s.applyPage([
      list("L1", { name: 'Quote " and \\ backslash' }),
      task("t1", { title: "Line\nbreak \u2028" }),
      { kind: "theme_image", id: "img1", seq: ++seq, deleted: false, data: IMAGE },
      { kind: "theme_image", id: "img2", seq: ++seq, deleted: false, data: IMAGE },
    ]);
    return build(s);
  };

  it("writes JSON that means the same as the archive, with each read picture's base64 as jpeg", () => {
    const a = withImages();
    const parts = archiveParts(a, (id) => (id === "img1" ? "AAEC" : null));
    const parsed = JSON.parse(parts.join("")) as typeof a;
    expect(parsed).toEqual({ ...a, pictures: [{ id: "img1", info: IMAGE, jpeg: "AAEC" }, { id: "img2", info: IMAGE }] });
    expect("jpeg" in parsed.pictures[1]!).toBe(false);
  });

  it("gives each picture's base64 a part of its own", () => {
    const parts = archiveParts(withImages(), (id) => (id === "img1" ? "QUJD".repeat(1000) : "WFla"));
    expect(parts).toContain("QUJD".repeat(1000));
    expect(parts).toContain("WFla");
  });

  it("writes an archive without pictures", () => {
    const a = build(new MirrorStore());
    expect(JSON.parse(archiveParts(a, () => null).join(""))).toEqual(a);
  });
});
