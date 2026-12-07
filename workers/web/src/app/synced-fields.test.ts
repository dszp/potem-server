import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { FeedChange, FeedSource, FeedTask } from "../sync/feed.ts";
import { memoryStorage } from "../sync/storage.ts";
import { MirrorStore } from "../sync/store.ts";
import { adaptersOf, createLoader, INFO_META } from "./loader.ts";
import type { ApiFetch } from "./host.ts";
import { TaskDetail } from "./views/TaskDetail.tsx";

const source = (over: Partial<FeedSource> = {}): FeedSource => ({
  adapter: "example", external_id: "42", url: null, name: "Example Co",
  comments: [], comments_dropped: 0, body_unreadable: false, ...over,
});
const taskData = (over: Partial<FeedTask> = {}): FeedTask => ({
  list_id: "L1", title: "Owned task", status: "notStarted", body: { type: "text", content: "A note" }, importance: "normal",
  categories: [], due: "2026-12-10", start: null, reminder: { on: false, at: null }, completed_at: null, recurrence: null,
  created_at: "2026-11-01T10:00:00Z", modified_at: "2026-11-01T10:00:00Z", order: null,
  my_day: { committed_day: null, committed_order: null, postponed_day: null },
  subresources_complete: true, steps: [], links: [], attachments: [], source: source(), ...over,
});
const change = (data: FeedTask, seq = 1): FeedChange => ({ kind: "task", id: "t1", seq, deleted: false, field_clock: {}, data });
const adapter = (synced_fields: string[], id = "example", state = "active") => ({ id, name: "Example Co", state, synced_fields });

function detail(store: MirrorStore) {
  return renderToStaticMarkup(
    createElement(TaskDetail, {
      store, id: "t1", today: "2026-12-03", timeZone: "UTC", onBack: () => {}, attachmentUrl: (id: string) => id,
      onOpenAttachment: () => {}, myDay: true,
    }),
  );
}
const LINE = /<p class="muted small">([^<]*kept in step with[^<]*)<\/p>/;
const line = (html: string) => LINE.exec(html)?.[1] ?? null;

describe("synced-field line", () => {
  it("fields in synced_fields show the line, in a fixed order, and only those fields", () => {
    const store = new MirrorStore();
    store.applyPage([change(taskData())]);
    store.setAdapters([adapter(["body", "due", "title"])]);
    expect(line(detail(store))).toBe("Title, due date and note are kept in step with Example Co.");
    store.setAdapters([adapter(["status"])]);
    expect(line(detail(store))).toBe("Status is kept in step with Example Co.");
    store.setAdapters([adapter(["title", "unknown_field"])]);
    expect(line(detail(store))).toBe("Title is kept in step with Example Co.");
  });

  it("empty synced_fields shows none", () => {
    const store = new MirrorStore();
    store.applyPage([change(taskData())]);
    store.setAdapters([adapter([])]);
    expect(line(detail(store))).toBeNull();
  });

  it("a task with no source, or whose adapter isn't listed, shows none", () => {
    const store = new MirrorStore();
    store.applyPage([change(taskData({ source: null }))]);
    store.setAdapters([adapter(["title"])]);
    expect(line(detail(store))).toBeNull();
    store.applyPage([change(taskData(), 2)]);
    store.setAdapters([adapter(["title"], "other")]);
    expect(line(detail(store))).toBeNull();
  });

  it("only an active adapter shows the line", () => {
    const store = new MirrorStore();
    store.applyPage([change(taskData())]);
    for (const state of ["off", "enabling", "paused", "error", "removing"]) {
      store.setAdapters([adapter(["title"], "example", state)]);
      expect(line(detail(store)), state).toBeNull();
    }
    store.setAdapters([adapter(["title"], "example", "active")]);
    expect(line(detail(store))).not.toBeNull();
  });

  it("the line changes when the adapters change, without a task change", () => {
    // No DOM in this project, so a re-render is a second render over the same store; the
    // store tests below prove the "adapters" subscription TaskDetail renders from fires.
    const store = new MirrorStore();
    store.applyPage([change(taskData())]);
    store.setAdapters([adapter(["title"])]);
    const before = store.task("t1");
    expect(line(detail(store))).toBe("Title is kept in step with Example Co.");
    store.setAdapters([adapter(["due"])]);
    expect(store.task("t1")).toBe(before);
    expect(line(detail(store))).toBe("Due date is kept in step with Example Co.");
  });

  it("markers update when sync/info changes without a task change", async () => {
    const store = new MirrorStore();
    let fields = ["title"];
    const api: ApiFetch = async (path) => {
      const body = path.startsWith("sync/info")
        ? { server_id: "srv-1", timezone: "UTC", capabilities: {}, adapters: [adapter(fields)] }
        : { cursor: "c", has_more: false, changes: [change(taskData(), 1)], backfill: { remaining: 0, failing: 0 } };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    };
    const storage = memoryStorage();
    const loader = createLoader(api, store, { signedOut: false }, storage);
    await loader.load();
    expect(line(detail(store))).toBe("Title is kept in step with Example Co.");
    const before = store.task("t1");
    const taskVersion = store.version({ task: "t1" });
    fields = ["body", "status"];
    await loader.refreshInfo();
    expect(store.task("t1")).toBe(before);
    expect(store.version({ task: "t1" })).toBe(taskVersion);
    expect(line(detail(store))).toBe("Status and note are kept in step with Example Co.");
    expect(loader.info()?.adapters[0]?.synced_fields).toEqual(["body", "status"]);
    expect(JSON.parse((await storage.meta(INFO_META))!).adapters[0].synced_fields).toEqual(["body", "status"]);
  });

  it("refreshInfo fails without touching the adapters when the read fails", async () => {
    const store = new MirrorStore();
    const api: ApiFetch = async () => new Response("{}", { status: 503 });
    const loader = createLoader(api, store, { signedOut: false }, memoryStorage());
    store.setAdapters([adapter(["title"])]);
    await expect(loader.refreshInfo()).rejects.toThrow();
    expect(store.adapters()).toHaveLength(1);
  });
});

describe("store adapters", () => {
  it("notifies once after a real change, not after an identical list, and bumps the version once", () => {
    const store = new MirrorStore();
    let calls = 0;
    store.subscribe("adapters", () => calls++);
    const v0 = store.version("adapters");
    store.setAdapters([adapter(["title"])]);
    expect(calls).toBe(1);
    expect(store.version("adapters")).toBe(v0 + 1);
    store.setAdapters([adapter(["title"])]);
    expect(calls).toBe(1);
    expect(store.version("adapters")).toBe(v0 + 1);
  });

  it("a changed state counts as a change", () => {
    const store = new MirrorStore();
    store.setAdapters([adapter(["title"])]);
    let calls = 0;
    store.subscribe("adapters", () => calls++);
    store.setAdapters([adapter(["title"], "example", "paused")]);
    expect(calls).toBe(1);
  });

  it("seal empties the list and notifies", () => {
    const store = new MirrorStore();
    store.setAdapters([adapter(["title"])]);
    let calls = 0;
    store.subscribe("adapters", () => calls++);
    store.seal();
    expect(store.adapters()).toEqual([]);
    expect(calls).toBe(1);
    store.setAdapters([adapter(["title"])]);
    expect(store.adapters()).toEqual([]);
  });
});

describe("adaptersOf", () => {
  it("answers [] for input that isn't a list", () => {
    for (const v of [{}, "adapters", null, undefined, 3]) expect(adaptersOf(v), String(v)).toEqual([]);
  });

  it("drops entries without a string id or name, and non-objects", () => {
    expect(adaptersOf([null, "x", 4, { name: "N" }, { id: "a" }, { id: 1, name: "N" }, { id: "ok", name: "Ok", state: "active", synced_fields: [] }])).toEqual([
      { id: "ok", name: "Ok", state: "active", synced_fields: [], problem: null },
    ]);
  });

  it("reads absent or malformed synced_fields as none, and keeps only the strings", () => {
    expect(adaptersOf([{ id: "a", name: "A" }])[0]?.synced_fields).toEqual([]);
    expect(adaptersOf([{ id: "a", name: "A", synced_fields: "title" }])[0]?.synced_fields).toEqual([]);
    expect(adaptersOf([{ id: "a", name: "A", synced_fields: ["title", 3, null, "due"] }])[0]?.synced_fields).toEqual(["title", "due"]);
  });

  it("reads a missing state as off, so no line shows", () => {
    expect(adaptersOf([{ id: "a", name: "A" }])[0]?.state).toBe("off");
  });
});
