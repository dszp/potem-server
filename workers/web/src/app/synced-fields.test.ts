import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { FeedChange, FeedSource, FeedTask } from "../sync/feed.ts";
import { memoryStorage } from "../sync/storage.ts";
import { MirrorStore } from "../sync/store.ts";
import { createLoader } from "./loader.ts";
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
const adapter = (synced_fields: string[], id = "example") => ({ id, name: "Example Co", icon: "star", state: "active", synced_fields });

function detail(store: MirrorStore) {
  return renderToStaticMarkup(
    createElement(TaskDetail, {
      store, id: "t1", today: "2026-12-03", timeZone: "UTC", onBack: () => {}, attachmentUrl: (id: string) => id,
      onOpenAttachment: () => {}, myDay: true,
    }),
  );
}
const marks = (html: string) => [...html.matchAll(/data-synced-field="(\w+)"[^>]*aria-label="([^"]*)"/g)].map((m) => [m[1], m[2]]);

describe("synced-field markers", () => {
  it("fields in synced_fields show the shared marker", () => {
    const store = new MirrorStore();
    store.applyPage([change(taskData())]);
    store.setAdapters([adapter(["title", "due"])]);
    const html = detail(store);
    expect(marks(html)).toEqual([
      ["title", "Shared with Example Co"],
      ["due", "Shared with Example Co"],
    ]);
  });

  it("empty synced_fields shows none", () => {
    const store = new MirrorStore();
    store.applyPage([change(taskData())]);
    store.setAdapters([adapter([])]);
    expect(detail(store)).not.toContain("data-synced-field");
  });

  it("a task with no source, or whose adapter isn't listed, shows none", () => {
    const store = new MirrorStore();
    store.applyPage([change(taskData({ source: null }))]);
    store.setAdapters([adapter(["title"])]);
    expect(detail(store)).not.toContain("data-synced-field");
    store.applyPage([change(taskData(), 2)]);
    store.setAdapters([adapter(["title"], "other")]);
    expect(detail(store)).not.toContain("data-synced-field");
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
    const loader = createLoader(api, store, { signedOut: false }, memoryStorage());
    await loader.load();
    expect(marks(detail(store)).map((m) => m[0])).toEqual(["title"]);
    const before = store.task("t1");
    fields = ["body", "status"];
    await loader.load();
    // The second load re-pulls the same row: only the info differs.
    expect(store.task("t1")).toEqual(before);
    expect(marks(detail(store)).map((m) => m[0]).sort()).toEqual(["body", "status"]);
  });
});
