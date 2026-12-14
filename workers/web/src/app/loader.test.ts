import { afterEach, describe, expect, it, vi } from "vitest";
import type { FeedChange, FeedPage } from "../sync/feed.ts";
import { memoryStorage } from "../sync/storage.ts";
import { MirrorStore } from "../sync/store.ts";
import { createBffFetch } from "./api.ts";
import { createSessionClient } from "./session.ts";
import { canUploadAttachments, changesFetchPage, createLoader, myDayDueToday, myDayOn, todayIn, watchFocus, watchVisiblePoll } from "./loader.ts";
import { type ApiFetch, SignedOutError } from "./host.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const list = (id: string, name: string): FeedChange => ({
  kind: "list",
  id,
  seq: 1,
  deleted: false,
  data: { name } as never,
});
const page = (changes: FeedChange[], cursor: string, has_more = false): FeedPage => ({
  cursor,
  has_more,
  changes,
  backfill: { remaining: 0, failing: 0 },
});

/** What storage saved: one list row by default, and no server info. */
const saved = (cursor: string | null, complete: boolean, rows: FeedChange[] = [list("l9", "Saved")], info: string | null = null) => ({
  cursor,
  complete,
  rows,
  info,
});

/** A session that stays signed in. */
const LIVE = { signedOut: false };

/** An ApiFetch stub: answers by path, records each path asked for. */
function stub(route: (path: string) => Response) {
  const paths: string[] = [];
  const fn: ApiFetch = async (path) => {
    paths.push(path);
    return route(path);
  };
  return { fn, paths };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("todayIn", () => {
  it("is the date in the given zone, not UTC", () => {
    const now = new Date("2026-11-27T04:30:00Z");
    expect(todayIn("America/New_York", now)).toBe("2026-11-26");
    expect(todayIn("UTC", now)).toBe("2026-11-27");
    expect(todayIn("Asia/Tokyo", new Date("2026-12-31T15:00:00Z"))).toBe("2027-01-01");
  });
});

describe("changesFetchPage", () => {
  it("asks for every task under scope all", async () => {
    const p = { cursor: "c1", has_more: false, changes: [], backfill: { remaining: 0, failing: 0 } };
    const { fn, paths } = stub(() => json(p));
    await changesFetchPage(fn, LIVE, "all")(null);
    await changesFetchPage(fn, LIVE, "all")("c1");
    expect(paths).toEqual(["sync/changes?scope=all&limit=1000", "sync/changes?scope=all&limit=1000&cursor=c1"]);
  });

  it("asks for scope=active&limit=1000, adding the cursor when there is one", async () => {
    const { fn, paths } = stub(() => json(page([], "7")));
    const fetchPage = changesFetchPage(fn, LIVE);
    await fetchPage(null);
    await fetchPage("abc/+=");
    expect(paths).toEqual([
      "sync/changes?scope=active&limit=1000",
      "sync/changes?scope=active&limit=1000&cursor=abc%2F%2B%3D",
    ]);
  });

  it("returns the page", async () => {
    const p = page([list("l1", "Example")], "9");
    const { fn } = stub(() => json(p));
    expect(await changesFetchPage(fn, LIVE)(null)).toEqual({ ok: true, page: p });
  });

  it.each(["cursor_reset", "cursor_expired"] as const)("maps 410 %s to the FetchPage 410 shape", async (error) => {
    const { fn } = stub(() => json({ error }, 410));
    expect(await changesFetchPage(fn, LIVE)("5")).toEqual({ ok: false, status: 410, error });
  });

  it("throws on a 410 with another body, and on any other failure", async () => {
    await expect(changesFetchPage(stub(() => json({ error: "gone" }, 410)).fn, LIVE)("5")).rejects.toThrow();
    await expect(changesFetchPage(stub(() => json({ error: "x" }, 502)).fn, LIVE)("5")).rejects.toThrow();
    await expect(changesFetchPage(stub(() => json({ error: "x" }, 400)).fn, LIVE)(null)).rejects.toThrow();
  });
});

describe("a sign-out while a feed page is being read", () => {
  it("leaves the store empty and throws SignedOutError", async () => {
    let releaseBody!: () => void;
    const bodyGate = new Promise<void>((r) => (releaseBody = r));
    let bodyStarted!: () => void;
    const reading = new Promise<void>((r) => (bodyStarted = r));
    const p = page([list("l1", "One")], "1");
    const fetchFn = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/bff/api/sync/info") return json({ server_id: "s", timezone: "UTC", capabilities: {} });
      // Headers now; pull runs only once res.json() reads (highWaterMark 0),
      // and the body arrives only when the gate opens.
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            bodyStarted();
            await bodyGate;
            controller.enqueue(new TextEncoder().encode(JSON.stringify(p)));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const store = new MirrorStore();
    const session = createSessionClient(fetchFn, { store, locks: null, channel: null });
    const loader = createLoader(createBffFetch(fetchFn, session), store, session, memoryStorage());
    const loading = loader.load();
    await reading;
    session.markSignedOut();
    releaseBody();
    await expect(loading).rejects.toBeInstanceOf(SignedOutError);
    expect(store.lists()).toEqual([]);
    expect(store.tasks()).toEqual([]);
  });
});

describe("createLoader", () => {
  const capabilities = { my_day: true, push: "websocket" };

  function server() {
    const feed: FeedPage[] = [page([list("l1", "One")], "1", true), page([list("l2", "Two")], "2")];
    return stub((path) => {
      if (path === "sync/info") return json({ server_id: "s", timezone: "America/New_York", capabilities, adapters: [] });
      const cursor = new URLSearchParams(path.split("?")[1]).get("cursor");
      if (cursor === null) return json(feed[0]);
      if (cursor === "1") return json(feed[1]);
      return json(page([list("l3", "Three")], "3"));
    });
  }

  it("reads /sync/info first, then pulls every page into the store", async () => {
    const { fn, paths } = server();
    const store = new MirrorStore();
    const loader = createLoader(fn, store, LIVE, memoryStorage());
    await loader.load();
    expect(paths).toEqual([
      "sync/info",
      "sync/changes?scope=active&limit=1000",
      "sync/changes?scope=active&limit=1000&cursor=1",
    ]);
    expect(store.lists().map((l) => l.id)).toEqual(["l1", "l2"]);
    expect(loader.info()).toEqual({ serverId: "s", timezone: "America/New_York", capabilities, adapters: [] });
  });

  const ids = (store: MirrorStore) => store.lists().map((l) => l.id).sort();

  it("a saved complete cursor pulls incrementally", async () => {
    const { fn, paths } = server();
    const store = new MirrorStore();
    const loader = createLoader(fn, store, LIVE, memoryStorage(), saved("2", true));
    expect(loader.hydrated()).toBe(true);
    await loader.load();
    expect(paths).toEqual(["sync/info", "sync/changes?scope=active&limit=1000&cursor=2"]);
    // Incremental: the saved row stays beside the new one.
    expect(ids(store)).toEqual(["l3", "l9"]);
  });

  it("a saved incomplete sync restarts from null", async () => {
    const { fn, paths } = server();
    const store = new MirrorStore();
    const loader = createLoader(fn, store, LIVE, memoryStorage(), saved("1", false));
    await loader.load();
    expect(paths).toEqual([
      "sync/info",
      "sync/changes?scope=active&limit=1000",
      "sync/changes?scope=active&limit=1000&cursor=1",
    ]);
    // A full sync replaces what was saved.
    expect(ids(store)).toEqual(["l1", "l2"]);
  });

  it("applies saved rows and is hydrated only for a complete saved sync with rows", () => {
    const { fn } = server();
    expect(createLoader(fn, new MirrorStore(), LIVE, memoryStorage()).hydrated()).toBe(false);
    expect(createLoader(fn, new MirrorStore(), LIVE, memoryStorage(), saved("2", true, [])).hydrated()).toBe(false);
    const store = new MirrorStore();
    expect(createLoader(fn, store, LIVE, memoryStorage(), saved("2", true)).hydrated()).toBe(true);
    expect(ids(store)).toEqual(["l9"]);
  });

  it("an incomplete saved sync is not hydrated, and its rows aren't shown", () => {
    const { fn } = server();
    const store = new MirrorStore();
    const loader = createLoader(fn, store, LIVE, memoryStorage(), saved("1", false));
    expect(loader.hydrated()).toBe(false);
    expect(store.lists()).toEqual([]);
  });

  it("info() returns the saved server info until a live read replaces it", async () => {
    const { fn } = server();
    const kept = JSON.stringify({ serverId: "s", timezone: "Asia/Tokyo", capabilities: { attachment_upload: true } });
    const loader = createLoader(fn, new MirrorStore(), LIVE, memoryStorage(), saved("2", true, undefined, kept));
    expect(loader.info()).toEqual({ serverId: "s", timezone: "Asia/Tokyo", capabilities: { attachment_upload: true }, adapters: [] });
    expect(loader.today(new Date("2026-12-31T15:00:00Z"))).toBe("2027-01-01");
    await loader.load();
    expect(loader.info()?.timezone).toBe("America/New_York");
  });

  it("ignores saved info that isn't a valid server info", () => {
    const { fn } = server();
    for (const bad of ["not json", "null", JSON.stringify({ serverId: "bad id!", timezone: "UTC", capabilities: {} }), JSON.stringify({ serverId: "s", timezone: "Nowhere/Else", capabilities: {} })]) {
      expect(createLoader(fn, new MirrorStore(), LIVE, memoryStorage(), saved("2", true, undefined, bad)).info(), bad).toBeNull();
    }
  });

  it("saves each live server info read to storage meta", async () => {
    const { fn } = server();
    const storage = memoryStorage();
    await createLoader(fn, new MirrorStore(), LIVE, storage).load();
    expect(JSON.parse((await storage.meta("info"))!)).toEqual({ serverId: "s", timezone: "America/New_York", capabilities, adapters: [] });
  });

  it("remembers My Day's Yesterday day in storage meta, only ever moving it forward", async () => {
    const { fn } = server();
    const storage = memoryStorage();
    const loader = createLoader(fn, new MirrorStore(), LIVE, storage);
    expect(await loader.catchUpDay()).toBeNull();
    await loader.rememberCatchUpDay("2026-12-12");
    await loader.rememberCatchUpDay("2026-12-10");
    expect(await loader.catchUpDay()).toBe("2026-12-12");
    expect(await storage.meta("suggest_catch_up_day")).toBe("2026-12-12");
    await storage.setMeta("suggest_catch_up_day", "garbage");
    expect(await loader.catchUpDay()).toBeNull();
  });

  it("discardSaved() empties the mirror and makes the next load a full sync", async () => {
    const { fn, paths } = server();
    const store = new MirrorStore();
    const loader = createLoader(fn, store, LIVE, memoryStorage(), saved("2", true));
    loader.discardSaved();
    expect(store.lists()).toEqual([]);
    expect(loader.hydrated()).toBe(false);
    await loader.load();
    expect(paths[1]).toBe("sync/changes?scope=active&limit=1000");
    expect(ids(store)).toEqual(["l1", "l2"]);
  });

  it("a second load after the saved cursor was used pulls in full, as before", async () => {
    const { fn, paths } = server();
    const store = new MirrorStore();
    const loader = createLoader(fn, store, LIVE, memoryStorage(), saved("2", true));
    await loader.load();
    paths.length = 0;
    await loader.load();
    expect(paths[1]).toBe("sync/changes?scope=active&limit=1000");
  });

  it("a load that fails keeps the saved cursor for the next try", async () => {
    let down = true;
    const { fn: up, paths } = server();
    const fn: ApiFetch = async (path, init) => {
      if (down && path.startsWith("sync/changes")) throw new TypeError("offline");
      return up(path, init);
    };
    const store = new MirrorStore();
    const loader = createLoader(fn, store, LIVE, memoryStorage(), saved("2", true));
    await expect(loader.load()).rejects.toThrow("offline");
    down = false;
    paths.length = 0;
    await loader.load();
    expect(paths).toEqual(["sync/info", "sync/changes?scope=active&limit=1000&cursor=2"]);
  });

  it("throws when /sync/info's server_id is missing or not [A-Za-z0-9-]{1,64}", async () => {
    for (const server_id of [undefined, "", "a b", "../x", 7]) {
      const fn = stub((path) => (path === "sync/info" ? json({ server_id, timezone: "UTC", capabilities: {} }) : json(page([], "1")))).fn;
      const loader = createLoader(fn, new MirrorStore(), LIVE, memoryStorage());
      await expect(loader.load(), JSON.stringify(server_id)).rejects.toThrow("server_id");
      expect(loader.info(), JSON.stringify(server_id)).toBeNull();
    }
  });

  it("computes today in the server's zone", async () => {
    const loader = createLoader(server().fn, new MirrorStore(), LIVE, memoryStorage());
    await loader.load();
    expect(loader.today(new Date("2026-11-27T04:30:00Z"))).toBe("2026-11-26");
  });

  it("falls back to the browser's zone when /sync/info has no timezone, and logs once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { fn } = stub((path) =>
      path === "sync/info" ? json({ server_id: "s", capabilities: {} }) : json(page([], "1")),
    );
    const loader = createLoader(fn, new MirrorStore(), LIVE, memoryStorage());
    await loader.load();
    await loader.load();
    expect(loader.info()?.timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("falls back to the browser's zone when /sync/info names a zone that doesn't exist", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { fn } = stub((path) =>
      path === "sync/info" ? json({ server_id: "s", timezone: "Not/AZone", capabilities: {} }) : json(page([], "1")),
    );
    const loader = createLoader(fn, new MirrorStore(), LIVE, memoryStorage());
    await loader.load();
    await loader.load();
    expect(loader.info()?.timezone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(() => loader.today()).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("throws when /sync/info fails", async () => {
    const loader = createLoader(stub(() => json({ error: "x" }, 502)).fn, new MirrorStore(), LIVE, memoryStorage());
    await expect(loader.load()).rejects.toThrow();
  });

  it("reload() pulls incrementally from the kept cursor", async () => {
    const { fn, paths } = server();
    const store = new MirrorStore();
    const loader = createLoader(fn, store, LIVE, memoryStorage());
    await loader.load();
    paths.length = 0;
    await loader.reload();
    expect(paths).toEqual(["sync/changes?scope=active&limit=1000&cursor=2"]);
    expect(store.lists().map((l) => l.id)).toEqual(["l1", "l2", "l3"]);
  });

  it("a reload whose commit rejects keeps the cursor, so the next reload asks from it again", async () => {
    const { fn, paths } = server();
    const inner = memoryStorage();
    let failing = false;
    const storage = {
      ...inner,
      async commit(c: Parameters<typeof inner.commit>[0]) {
        if (failing) throw new Error("disk full");
        await inner.commit(c);
      },
    };
    const store = new MirrorStore();
    const loader = createLoader(fn, store, LIVE, storage);
    await loader.load();
    failing = true;
    await expect(loader.reload()).rejects.toThrow(/disk full/);
    expect(store.lists().map((l) => l.id)).toEqual(["l1", "l2"]);
    failing = false;
    paths.length = 0;
    await loader.reload();
    expect(paths).toEqual(["sync/changes?scope=active&limit=1000&cursor=2"]);
    expect(store.lists().map((l) => l.id)).toEqual(["l1", "l2", "l3"]);
  });

  it("a reload whose commit fails because sign-out erased the storage rejects with SignedOutError", async () => {
    const { fn } = server();
    const inner = memoryStorage();
    const session = { signedOut: false };
    let signOutBeforeCommit = false;
    const storage = {
      ...inner,
      async commit(c: Parameters<typeof inner.commit>[0]) {
        // Sign-out lands after the page arrived and before its commit.
        if (signOutBeforeCommit) {
          session.signedOut = true;
          await inner.erase();
        }
        await inner.commit(c);
      },
    };
    const loader = createLoader(fn, new MirrorStore(), session, storage);
    await loader.load();
    signOutBeforeCommit = true;
    await expect(loader.reload()).rejects.toBeInstanceOf(SignedOutError);
  });

  it("reload() before a load does nothing", async () => {
    const { fn, paths } = server();
    await createLoader(fn, new MirrorStore(), LIVE, memoryStorage()).reload();
    expect(paths).toEqual([]);
  });

  it("onPulled runs after each pull that succeeds, and not after one that fails", async () => {
    let fail = false;
    const { fn } = stub((path) => {
      if (path === "sync/info") return json({ server_id: "s", timezone: "America/New_York", capabilities: {} });
      return fail ? json({ error: "x" }, 502) : json(page([], "1"));
    });
    const loader = createLoader(fn, new MirrorStore(), LIVE, memoryStorage());
    const seen: string[] = [];
    const stop = loader.onPulled(() => seen.push("pulled"));
    await loader.load();
    await loader.reload();
    await loader.pullAfter();
    expect(seen).toEqual(["pulled", "pulled", "pulled"]);
    fail = true;
    await expect(loader.reload()).rejects.toThrow();
    expect(seen).toHaveLength(3);
    fail = false;
    stop();
    await loader.reload();
    expect(seen).toHaveLength(3);
  });

  it("concurrent reloads share one pull", async () => {
    const { fn, paths } = server();
    const loader = createLoader(fn, new MirrorStore(), LIVE, memoryStorage());
    await loader.load();
    paths.length = 0;
    await Promise.all([loader.reload(), loader.reload()]);
    expect(paths).toHaveLength(1);
  });
});

describe("canUploadAttachments", () => {
  it("is on only when capabilities.attachment_upload is true", () => {
    expect(canUploadAttachments({ serverId: "s", timezone: "UTC", capabilities: { attachment_upload: true }, adapters: [] })).toBe(true);
    expect(canUploadAttachments({ serverId: "s", timezone: "UTC", capabilities: { attachment_upload: "yes" }, adapters: [] })).toBe(false);
    expect(canUploadAttachments({ serverId: "s", timezone: "UTC", capabilities: {}, adapters: [] })).toBe(false);
    expect(canUploadAttachments(null)).toBe(false);
  });
});

describe("myDayDueToday", () => {
  it("is on only when capabilities.my_day_due_today is true", () => {
    expect(myDayDueToday({ serverId: "s", timezone: "UTC", capabilities: { my_day_due_today: true }, adapters: [] })).toBe(true);
    expect(myDayDueToday({ serverId: "s", timezone: "UTC", capabilities: { my_day_due_today: false }, adapters: [] })).toBe(false);
    expect(myDayDueToday({ serverId: "s", timezone: "UTC", capabilities: {}, adapters: [] })).toBe(false);
    expect(myDayDueToday(null)).toBe(false);
  });
});

describe("myDayOn", () => {
  it("is off only when /sync/info says my_day: false", () => {
    expect(myDayOn({ serverId: "s", timezone: "UTC", capabilities: { my_day: false }, adapters: [] })).toBe(false);
    expect(myDayOn({ serverId: "s", timezone: "UTC", capabilities: { my_day: true }, adapters: [] })).toBe(true);
    expect(myDayOn({ serverId: "s", timezone: "UTC", capabilities: {}, adapters: [] })).toBe(true);
    expect(myDayOn(null)).toBe(true);
  });
});

describe("pullAfter", () => {
  // A feed whose incremental pages wait until released, so a pull can be held in flight.
  function gatedServer() {
    const gates: (() => void)[] = [];
    let n = 0;
    const paths: string[] = [];
    const fn: ApiFetch = async (path) => {
      paths.push(path);
      if (path === "sync/info") return json({ server_id: "s", timezone: "UTC", capabilities: {} });
      const cursor = new URLSearchParams(path.split("?")[1]).get("cursor");
      if (cursor === null) return json(page([], "0"));
      await new Promise<void>((r) => gates.push(r));
      n += 1;
      return json(page([list(`l${n}`, "Example")], String(n)));
    };
    return { fn, paths, gates };
  }
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));

  it("waits for a pull already in flight, then runs a fresh one", async () => {
    const { fn, paths, gates } = gatedServer();
    const loader = createLoader(fn, new MirrorStore(), LIVE, memoryStorage());
    await loader.load();
    paths.length = 0;
    const early = loader.reload();
    await tick();
    let done = false;
    const after = loader.pullAfter().then(() => (done = true));
    await tick();
    expect(paths).toHaveLength(1);
    gates.shift()!();
    await early;
    await tick();
    // The in-flight pull may have started before the server applied the
    // edit, so pullAfter doesn't count it: a second pull starts.
    expect(done).toBe(false);
    expect(paths).toEqual(["sync/changes?scope=active&limit=1000&cursor=0", "sync/changes?scope=active&limit=1000&cursor=1"]);
    gates.shift()!();
    await after;
  });

  it("runs a fresh pull at once when none is in flight, and still pulls after a failed one", async () => {
    let fail = true;
    const paths: string[] = [];
    const fn: ApiFetch = async (path) => {
      paths.push(path);
      if (path === "sync/info") return json({ server_id: "s", timezone: "UTC", capabilities: {} });
      if (path.includes("cursor=") && fail) {
        fail = false;
        return json({ error: "x" }, 502);
      }
      return json(page([], "1"));
    };
    const loader = createLoader(fn, new MirrorStore(), LIVE, memoryStorage());
    await loader.load();
    paths.length = 0;
    const failing = loader.reload();
    const after = loader.pullAfter();
    await expect(failing).rejects.toThrow();
    await after;
    expect(paths).toHaveLength(2);
  });

  // A page that shows saved data can send edits before its first load.
  it("rejects before the first load, without a request: no pull has brought the server's state", async () => {
    const { fn, paths } = gatedServer();
    const loader = createLoader(fn, new MirrorStore(), LIVE, memoryStorage());
    await expect(loader.pullAfter()).rejects.toThrow();
    expect(paths).toEqual([]);
  });

  it("waits for a first load in flight, then pulls after it", async () => {
    const { fn, paths, gates } = gatedServer();
    const loader = createLoader(fn, new MirrorStore(), LIVE, memoryStorage(), saved("0", true));
    const loading = loader.load();
    await tick();
    let done = false;
    const after = loader.pullAfter().then(() => (done = true));
    gates.shift()!();
    await loading;
    await tick();
    expect(done).toBe(false);
    expect(paths).toEqual([
      "sync/info",
      "sync/changes?scope=active&limit=1000&cursor=0",
      "sync/changes?scope=active&limit=1000&cursor=1",
    ]);
    gates.shift()!();
    await after;
  });

  it("rejects when the first load it waited for fails", async () => {
    const fn: ApiFetch = async (path) => (path === "sync/info" ? json({ server_id: "s", timezone: "UTC", capabilities: {} }) : json({ error: "x" }, 502));
    const loader = createLoader(fn, new MirrorStore(), LIVE, memoryStorage());
    const loading = loader.load();
    const after = loader.pullAfter();
    await expect(loading).rejects.toThrow();
    await expect(after).rejects.toThrow();
  });
});

describe("watchFocus", () => {
  it("reloads on focus at most once every 30 s", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-27T12:00:00Z"));
    const target = new EventTarget();
    const reload = vi.fn(async () => {});
    const stop = watchFocus({ reload }, target);
    target.dispatchEvent(new Event("focus"));
    expect(reload).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(30_000);
    target.dispatchEvent(new Event("focus"));
    target.dispatchEvent(new Event("focus"));
    expect(reload).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(30_000);
    stop();
    target.dispatchEvent(new Event("focus"));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("watchVisiblePoll", () => {
  // A document whose visibility the test controls; the poll listens on it.
  function fakeDoc(state: "visible" | "hidden") {
    const doc = new EventTarget() as EventTarget & { visibilityState: string };
    doc.visibilityState = state;
    return doc;
  }

  it("pulls every 30 s while the page is visible", () => {
    vi.useFakeTimers();
    const doc = fakeDoc("visible");
    const reload = vi.fn(async () => {});
    const stop = watchVisiblePoll({ reload }, doc);
    vi.advanceTimersByTime(29_999);
    expect(reload).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(1);
    expect(reload).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(reload).toHaveBeenCalledTimes(3);
    stop();
    vi.advanceTimersByTime(60_000);
    expect(reload).toHaveBeenCalledTimes(3);
  });

  it("doesn't pull while hidden, and pulls when the page is shown after 30 s or more", () => {
    vi.useFakeTimers();
    const doc = fakeDoc("visible");
    const reload = vi.fn(async () => {});
    const stop = watchVisiblePoll({ reload }, doc);
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(120_000);
    expect(reload).toHaveBeenCalledTimes(0);
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(reload).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(30_000);
    expect(reload).toHaveBeenCalledTimes(2);
    stop();
  });

  it("doesn't pull on a quick hide-and-show, and keeps the 30 s rhythm", () => {
    vi.useFakeTimers();
    const doc = fakeDoc("visible");
    const reload = vi.fn(async () => {});
    const stop = watchVisiblePoll({ reload }, doc);
    vi.advanceTimersByTime(10_000);
    doc.visibilityState = "hidden";
    doc.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(5_000);
    doc.visibilityState = "visible";
    doc.dispatchEvent(new Event("visibilitychange"));
    expect(reload).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(15_000);
    expect(reload).toHaveBeenCalledTimes(1);
    stop();
  });

  it("starts paused when the page loads hidden", () => {
    vi.useFakeTimers();
    const doc = fakeDoc("hidden");
    const reload = vi.fn(async () => {});
    const stop = watchVisiblePoll({ reload }, doc);
    vi.advanceTimersByTime(90_000);
    expect(reload).toHaveBeenCalledTimes(0);
    stop();
  });

  it("survives a failed pull", async () => {
    vi.useFakeTimers();
    const doc = fakeDoc("visible");
    const reload = vi.fn(async () => {
      throw new Error("offline");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const stop = watchVisiblePoll({ reload }, doc);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reload).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
    stop();
  });
});

describe("createLoader: reporting what the server did", () => {
  type Result = "ok" | "network" | "server";
  function setup(route: (path: string) => Response, session: { signedOut: boolean } = { signedOut: false }) {
    const { fn } = stub(route);
    const reports: Result[] = [];
    const loader = createLoader(fn, new MirrorStore(), session, memoryStorage(), undefined, (r) => reports.push(r));
    return { loader, reports };
  }
  const ok = (path: string) =>
    path === "sync/info" ? json({ server_id: "s", timezone: "UTC", capabilities: {} }) : json(page([list("l1", "One")], "1"));

  it("reports ok after a load and after a reload", async () => {
    const { loader, reports } = setup(ok);
    await loader.load();
    await loader.reload();
    expect(reports).toEqual(["ok", "ok"]);
  });

  it("reports server when /sync/info or a pull is answered with an error", async () => {
    const a = setup(() => json({}, 503));
    await expect(a.loader.load()).rejects.toThrow();
    expect(a.reports).toEqual(["server"]);

    let failing = false;
    const b = setup((path) => (failing && path !== "sync/info" ? json({}, 503) : ok(path)));
    await b.loader.load();
    failing = true;
    await expect(b.loader.reload()).rejects.toThrow();
    expect(b.reports).toEqual(["ok", "server"]);
  });

  it("reports network when the request never got an answer", async () => {
    const reports: Result[] = [];
    const down: ApiFetch = async () => {
      throw new TypeError("Failed to fetch");
    };
    const loader = createLoader(down, new MirrorStore(), { signedOut: false }, memoryStorage(), undefined, (r) => reports.push(r));
    await expect(loader.load()).rejects.toThrow("Failed to fetch");
    expect(reports).toEqual(["network"]);

    // A pull that fails after /sync/info worked.
    const reports2: Result[] = [];
    const half: ApiFetch = async (path) => {
      if (path === "sync/info") return ok(path);
      throw new DOMException("timed out", "TimeoutError");
    };
    const l2 = createLoader(half, new MirrorStore(), { signedOut: false }, memoryStorage(), undefined, (r) => reports2.push(r));
    await expect(l2.load()).rejects.toThrow();
    expect(reports2).toEqual(["network"]);
  });

  it("reads a 200 /sync/info with a null body as the server's fault, not the network's", async () => {
    const { loader, reports } = setup((path) => (path === "sync/info" ? json(null) : ok(path)));
    await expect(loader.load()).rejects.toThrow();
    expect(reports).toEqual(["server"]);
  });

  it("reads a feed page that doesn't parse, or is malformed, as the server's fault", async () => {
    const bad = setup((path) => (path === "sync/info" ? ok(path) : new Response("not json", { status: 200 })));
    await expect(bad.loader.load()).rejects.toThrow();
    expect(bad.reports).toEqual(["server"]);
    const nullPage = setup((path) => (path === "sync/info" ? ok(path) : json(null)));
    await expect(nullPage.loader.load()).rejects.toThrow();
    expect(nullPage.reports).toEqual(["server"]);
  });

  it("reads a body that never arrives as no answer", async () => {
    const broken = () => {
      const res = json({});
      res.json = async () => {
        throw new TypeError("network error");
      };
      return res;
    };
    const { loader, reports } = setup((path) => (path === "sync/info" ? broken() : ok(path)));
    await expect(loader.load()).rejects.toThrow();
    expect(reports).toEqual(["network"]);
  });

  it("doesn't report a pull that failed because the session ended", async () => {
    const session = { signedOut: false };
    const { loader, reports } = setup((path) => {
      if (path !== "sync/info") session.signedOut = true;
      return path === "sync/info" ? ok(path) : json({}, 503);
    }, session);
    await expect(loader.load()).rejects.toBeInstanceOf(SignedOutError);
    expect(reports).toEqual([]);
  });
});
