import { describe, expect, it, vi } from "vitest";
import type { FeedChange, FeedThemeImage } from "../sync/feed.ts";
import { MirrorStore } from "../sync/store.ts";
import { exportAllTasks } from "./export.ts";
import { NetworkError, SignedOutError } from "./host.ts";
import { localDay } from "./note-text.ts";

const IMAGE: FeedThemeImage = { content_type: "image/jpeg", size: 3, width: 2, height: 1, brightness: null, created_at: "2026-11-01T10:00:00.000Z" };
const image = (id: string): FeedChange => ({ kind: "theme_image", id, seq: 1, deleted: false, data: IMAGE });
const NOW = new Date(2026, 10, 28, 23, 30); // local time

function setup(api: (path: string) => Promise<Response>) {
  const store = new MirrorStore();
  const saveFile = vi.fn<(name: string, contents: string, type: string) => void>();
  const run = () => exportAllTasks({ store, api: vi.fn(api), saveFile, now: () => NOW });
  return { store, saveFile, run };
}
const saved = (saveFile: ReturnType<typeof setup>["saveFile"]) => JSON.parse(saveFile.mock.calls[0]![1]) as Record<string, unknown>;

describe("exportAllTasks", () => {
  it("saves one JSON file named for the browser's local date", async () => {
    const { saveFile, run } = setup(async () => new Response(null, { status: 404 }));
    await run();
    expect(saveFile).toHaveBeenCalledTimes(1);
    const [name, , type] = saveFile.mock.calls[0]!;
    expect(name).toBe(`Potem Tasks ${localDay(NOW)}.json`);
    expect(type).toBe("application/json");
    expect(saved(saveFile)).toMatchObject({ format: "potem-tasks", version: 1, app: "Potem Web", source: { kind: "server" }, exported_at: NOW.toISOString() });
  });

  it("reads each theme image through the sync API and puts its bytes in as base64", async () => {
    const paths: string[] = [];
    const { store, saveFile, run } = setup(async (path) => {
      paths.push(path);
      return new Response(new Uint8Array([0, 1, 2]), { status: 200, headers: { "content-type": "image/jpeg" } });
    });
    store.applyPage([image("a/b")]);
    await run();
    expect(paths).toEqual(["theme-images/a%2Fb"]);
    expect(saved(saveFile).pictures).toEqual([{ id: "a/b", info: IMAGE, jpeg: "AAEC" }]);
  });

  it("base64s a picture larger than one chunk", async () => {
    const bytes = new Uint8Array(100_000).map((_, i) => i % 256);
    const { store, saveFile, run } = setup(async () => new Response(bytes, { status: 200 }));
    store.applyPage([image("big")]);
    await run();
    const jpeg = (saved(saveFile).pictures as { jpeg: string }[])[0]!.jpeg;
    expect(Buffer.from(jpeg, "base64").equals(Buffer.from(bytes))).toBe(true);
  });

  it("exports a picture it couldn't read without its bytes, and still saves the file", async () => {
    const { store, saveFile, run } = setup(async (path) => {
      if (path.endsWith("offline")) throw new NetworkError(new TypeError("Failed to fetch"));
      return new Response("{}", { status: 404 });
    });
    store.applyPage([image("offline"), image("gone")]);
    await run();
    expect(saved(saveFile).pictures).toEqual([
      { id: "offline", info: IMAGE },
      { id: "gone", info: IMAGE },
    ]);
  });

  it("saves nothing once the session has ended", async () => {
    const { store, saveFile, run } = setup(async () => {
      throw new SignedOutError();
    });
    store.applyPage([image("a")]);
    await expect(run()).rejects.toBeInstanceOf(SignedOutError);
    expect(saveFile).not.toHaveBeenCalled();
  });
});
