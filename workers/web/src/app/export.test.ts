import { describe, expect, it, vi } from "vitest";
import type { FeedChange, FeedPage, FeedTask, FeedThemeImage } from "../sync/feed.ts";
import type { Mutation } from "../sync/mutation.ts";
import { type ExportDeps, exportAllTasks, exportNotice } from "./export.ts";
import { NetworkError, SignedOutError } from "./host.ts";
import { localDay } from "./note-text.ts";

const IMAGE: FeedThemeImage = { content_type: "image/jpeg", size: 3, width: 2, height: 1, brightness: null, created_at: "2026-11-01T10:00:00.000Z" };
const NOW = new Date(2026, 10, 28, 23, 30); // local time

function taskData(over: Partial<FeedTask> = {}): FeedTask {
  return {
    list_id: "D", title: "T", status: "notStarted", body: null, importance: "normal", categories: [], due: null, start: null,
    reminder: { on: false, at: null }, completed_at: null, recurrence: null, created_at: "2026-11-01T10:00:00Z",
    modified_at: null, order: null, my_day: { committed_day: null, committed_order: null, postponed_day: null },
    subresources_complete: true, steps: [], links: [], attachments: [], source: null, ...over,
  };
}
const task = (id: string, over: Partial<FeedTask> = {}): FeedChange => ({ kind: "task", id, seq: 1, deleted: false, data: taskData(over), field_clock: {} });
const defaultList: FeedChange = {
  kind: "list", id: "D", seq: 1, deleted: false,
  data: { name: "Tasks", sync: "todo", wellknown: "defaultList", is_owner: true, is_shared: false, group_id: null, sort_key: null, theme: { color: null, background: null }, image_id: null, image_style: null },
};
const image = (id: string): FeedChange => ({ kind: "theme_image", id, seq: 1, deleted: false, data: IMAGE });
const page = (changes: FeedChange[], cursor: string, has_more: boolean): FeedPage => ({ cursor, has_more, changes, backfill: { remaining: 0, failing: 0 } });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A feed served as `pages` under scope=all; any other path is a test failure. */
function setup(pages: FeedPage[], over: Partial<ExportDeps> = {}) {
  const paths: string[] = [];
  const saveFile = vi.fn<(name: string, parts: BlobPart[], type: string) => void>();
  const deps: ExportDeps = {
    api: async (path) => {
      paths.push(path);
      const m = /^sync\/changes\?scope=all&limit=1000(?:&cursor=(\d+))?$/.exec(path);
      if (!m) throw new Error(`unexpected path ${path}`);
      return json(pages[m[1] === undefined ? 0 : Number(m[1])]);
    },
    readThemeImage: async () => new Response(new Uint8Array([0, 1, 2]), { status: 200 }),
    saveFile,
    online: true,
    session: { signedOut: false },
    pending: [],
    context: { today: "2026-11-28", defaultListId: "D" },
    stillCurrent: () => true,
    now: () => NOW,
    ...over,
  };
  return { deps, paths, saveFile };
}
type SavedFile = { tasks: { sid: string; data: FeedTask }[]; pictures: { id: string; jpeg?: string }[] } & Record<string, unknown>;
const file = (saveFile: ReturnType<typeof setup>["saveFile"]): SavedFile => JSON.parse(saveFile.mock.calls[0]![1].join("")) as SavedFile;

describe("exportAllTasks", () => {
  it("refuses offline: no request, no file", async () => {
    const { deps, paths, saveFile } = setup([], { online: false });
    expect(await exportAllTasks(deps)).toEqual({ status: "offline" });
    expect(paths).toEqual([]);
    expect(saveFile).not.toHaveBeenCalled();
  });

  it("pulls every task under scope all, page by page from the start, and saves one JSON file named for the local date", async () => {
    const { deps, paths, saveFile } = setup([
      page([defaultList, task("open")], "1", true),
      page([task("old", { status: "completed", completed_at: "2025-01-02" })], "2", false),
    ]);
    expect(await exportAllTasks(deps)).toEqual({ status: "saved", unreadPictures: 0, tasksLeftOut: 0 });
    expect(paths).toEqual(["sync/changes?scope=all&limit=1000", "sync/changes?scope=all&limit=1000&cursor=1"]);
    const [name, , type] = saveFile.mock.calls[0]!;
    expect(name).toBe(`Potem Tasks ${localDay(NOW)}.json`);
    expect(type).toBe("application/json");
    const f = file(saveFile);
    expect(f).toMatchObject({ format: "potem-tasks", version: 1, app: "Potem Web", source: { kind: "server" }, exported_at: NOW.toISOString() });
    expect(f.tasks.map((t) => t.sid)).toEqual(["open", "old"]);
  });

  it("applies the pending edits as they were when the export began", async () => {
    const pending: Mutation[] = [{ id: "m1", at: "2026-11-28T12:00:00.000Z", op: "task.update", sid: "t1", fields: { title: "After" } }];
    const { deps, saveFile } = setup([page([defaultList, task("t1", { title: "Before" })], "1", false)], { pending });
    const run = exportAllTasks(deps);
    // An edit queued after the click isn't in the file.
    pending.push({ id: "m2", at: "2026-11-28T12:00:01.000Z", op: "task.update", sid: "t1", fields: { title: "Later" } });
    await run;
    expect(file(saveFile).tasks.map((t) => t.data.title)).toEqual(["After"]);
  });

  it("reads each picture and writes its bytes as base64; counts the ones it couldn't read", async () => {
    const reads: string[] = [];
    const { deps, saveFile } = setup([page([image("ok"), image("gone"), image("offline")], "1", false)], {
      readThemeImage: async (id) => {
        reads.push(id);
        if (id === "offline") throw new NetworkError(new TypeError("Failed to fetch"));
        return id === "ok" ? new Response(new Uint8Array([0, 1, 2]), { status: 200 }) : json({}, 404);
      },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await exportAllTasks(deps)).toEqual({ status: "saved", unreadPictures: 2, tasksLeftOut: 0 });
    warn.mockRestore();
    expect(reads).toEqual(["ok", "gone", "offline"]);
    expect(file(saveFile).pictures).toEqual([
      { id: "ok", info: IMAGE, jpeg: "AAEC" },
      { id: "gone", info: IMAGE },
      { id: "offline", info: IMAGE },
    ]);
  });

  it("base64s a picture larger than one chunk", async () => {
    const bytes = new Uint8Array(100_000).map((_, i) => i % 256);
    const { deps, saveFile } = setup([page([image("big")], "1", false)], { readThemeImage: async () => new Response(bytes, { status: 200 }) });
    await exportAllTasks(deps);
    expect(Buffer.from(file(saveFile).pictures[0]!.jpeg!, "base64").equals(Buffer.from(bytes))).toBe(true);
  });

  it("reports the tasks with no list it left out", async () => {
    const { deps } = setup([page([task("t1", { list_id: null })], "1", false)]);
    expect(await exportAllTasks(deps)).toEqual({ status: "saved", unreadPictures: 0, tasksLeftOut: 1 });
  });

  // Online at the start, so a pull with no answer (a dropped connection or the
  // 30 s timeout) is a failure to retry, not "Connect to export".
  it("fails, saving nothing, when the pull gets no answer after starting online", async () => {
    const { deps, saveFile } = setup([], {
      api: async () => {
        throw new NetworkError(new TypeError("Failed to fetch"));
      },
    });
    await expect(exportAllTasks(deps)).rejects.toBeInstanceOf(NetworkError);
    expect(saveFile).not.toHaveBeenCalled();
  });

  it("stops reading pictures once the tab is no longer the active one", async () => {
    let current = true;
    const reads: string[] = [];
    const { deps, saveFile } = setup([page([image("a"), image("b")], "1", false)], {
      readThemeImage: async (id: string) => {
        reads.push(id);
        current = false;
        return new Response(new Uint8Array([1]));
      },
      stillCurrent: () => current,
    });
    await expect(exportAllTasks(deps)).rejects.toThrow();
    expect(reads).toEqual(["a"]);
    expect(saveFile).not.toHaveBeenCalled();
  });

  it("saves nothing when the tab stops being the active one, or the session ends, before the file is saved", async () => {
    let current = true;
    const { deps, saveFile } = setup([page([defaultList, image("a")], "1", false)], {
      stillCurrent: () => current,
      readThemeImage: async () => {
        current = false;
        return new Response(new Uint8Array([1]), { status: 200 });
      },
    });
    await expect(exportAllTasks(deps)).rejects.toThrow();
    expect(saveFile).not.toHaveBeenCalled();
  });

  it("saves nothing once the session has ended", async () => {
    const { deps, saveFile } = setup([], {
      api: async () => {
        throw new SignedOutError();
      },
    });
    await expect(exportAllTasks(deps)).rejects.toBeInstanceOf(SignedOutError);
    expect(saveFile).not.toHaveBeenCalled();
  });
});

describe("exportNotice", () => {
  it("says what happened, in the app's offline phrasing when offline", () => {
    expect(exportNotice({ status: "offline" })).toBe("Connect to export all tasks.");
    expect(exportNotice({ status: "saved", unreadPictures: 0, tasksLeftOut: 0 })).toBe("Exported.");
    expect(exportNotice({ status: "saved", unreadPictures: 1, tasksLeftOut: 0 })).toBe("Exported. 1 picture couldn't be read.");
    expect(exportNotice({ status: "saved", unreadPictures: 2, tasksLeftOut: 3 })).toBe(
      "Exported. 2 pictures couldn't be read. 3 tasks with no list were left out.",
    );
    expect(exportNotice({ status: "saved", unreadPictures: 0, tasksLeftOut: 1 })).toBe("Exported. 1 task with no list was left out.");
    expect(exportNotice("failed")).toBe("Export didn't finish. Try again.");
  });
});
