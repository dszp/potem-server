import { afterEach, describe, expect, it, vi } from "vitest";
import type { FeedChange, FeedPage } from "../sync/feed.ts";
import { memoryStorage } from "../sync/storage.ts";
import { MirrorStore } from "../sync/store.ts";
import { type ApiFetch, type KeyCheck, NetworkError, SignedOutError } from "./host.ts";
import { createConnectivity, networkUp } from "./offline.ts";
import type { Mutation } from "../sync/mutation.ts";
import { createEditing } from "./editing.ts";
import { createLoader } from "./loader.ts";
import { createSessionClient } from "./session.ts";
import {
  DROPPED_EDITS_PREF,
  DROPPED_UPLOADS_PREF,
  rememberDroppedUploads,
  takeDroppedUploadsText,
  type StartState,
  type Verdict,
  createStart,
  createStorageGate,
  leaveOldServer,
  readSavedStart,
  afterHello,
  reconnect,
  retryUnfinishedStart,
  failureKind,
  takeDroppedEditsText,
} from "./start.ts";

afterEach(() => vi.restoreAllMocks());

const settle = () => new Promise<void>((r) => setTimeout(r, 0));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** An OpenedStorage's check: keyCheck settles when settle() is called; recheck() answers what the network says. */
function fakeOpened(network: () => KeyCheck = () => ({ status: "unchecked" })) {
  let settled: KeyCheck | null = null;
  let resolve!: (c: KeyCheck) => void;
  const keyCheck = new Promise<KeyCheck>((r) => (resolve = r));
  const settleWith = (c: KeyCheck) => {
    if (settled) return;
    settled = c;
    resolve(c);
  };
  const recheck = vi.fn(async (): Promise<KeyCheck> => {
    if (settled) return settled;
    const c = network();
    if (c.status !== "unchecked") settleWith(c);
    return c;
  });
  return { keyCheck, recheck, settle: settleWith };
}

function gateFor(opened: ReturnType<typeof fakeOpened> | null) {
  const online = new EventTarget();
  const onRekeyed = vi.fn();
  const onServerChanged = vi.fn();
  const gate = createStorageGate({ opened, online, onRekeyed, onServerChanged });
  let readied = false;
  return {
    gate,
    online,
    onRekeyed,
    onServerChanged,
    /** Starts waiting on ready(); returns whether it has resolved so far. */
    watchReady() {
      void gate.ready().then(() => (readied = true));
      return () => readied;
    },
  };
}

describe("createStorageGate", () => {
  it("without storage, check() is ok and ready() resolves", async () => {
    const g = gateFor(null);
    expect(await g.gate.check()).toBe("ok");
    await g.gate.ready();
  });

  it("an online open's settled check is ok at once", async () => {
    const opened = fakeOpened();
    opened.settle({ status: "same" });
    const g = gateFor(opened);
    const isReady = g.watchReady();
    expect(await g.gate.check()).toBe("ok");
    await settle();
    expect(isReady()).toBe(true);
  });

  it("an offline open stays unready while the network doesn't answer, and check() says unreachable", async () => {
    const opened = fakeOpened();
    const g = gateFor(opened);
    const isReady = g.watchReady();
    expect(await g.gate.check()).toBe("unreachable");
    expect(opened.recheck).toHaveBeenCalledTimes(1);
    await settle();
    expect(isReady()).toBe(false);
  });

  it("rechecks when the browser comes back online, and is ready once the check passes", async () => {
    let network: KeyCheck = { status: "unchecked" };
    const opened = fakeOpened(() => network);
    const g = gateFor(opened);
    const isReady = g.watchReady();
    network = { status: "same" };
    g.online.dispatchEvent(new Event("online"));
    expect(opened.recheck).toHaveBeenCalledTimes(1);
    await settle();
    expect(isReady()).toBe(true);
  });

  it("a re-key drops the saved rows once, and is ok", async () => {
    const opened = fakeOpened(() => ({ status: "rekeyed" }));
    const g = gateFor(opened);
    expect(await g.gate.check()).toBe("ok");
    expect(await g.gate.check()).toBe("ok");
    await g.gate.ready();
    expect(g.onRekeyed).toHaveBeenCalledTimes(1);
    expect(g.onServerChanged).not.toHaveBeenCalled();
  });

  it("another server's database that was replaced hands over to onServerChanged once and never readies", async () => {
    const opened = fakeOpened(() => ({ status: "wrong_server", from: "a", to: "b", unsent: 2, switched: true }));
    const g = gateFor(opened);
    const isReady = g.watchReady();
    expect(await g.gate.check()).toBe("switching");
    expect(await g.gate.check()).toBe("switching");
    await settle();
    expect(g.onServerChanged).toHaveBeenCalledTimes(1);
    expect(g.onServerChanged).toHaveBeenCalledWith(2);
    expect(isReady()).toBe(false);
  });

  it.each<[string, KeyCheck]>([
    ["a failed check", { status: "failed" }],
    ["a server switch that couldn't open the new database", { status: "wrong_server", from: "a", to: "b", unsent: 0, switched: false }],
  ])("%s is failed and never readies", async (_, result) => {
    const opened = fakeOpened(() => result);
    const g = gateFor(opened);
    const isReady = g.watchReady();
    expect(await g.gate.check()).toBe("failed");
    await settle();
    expect(isReady()).toBe(false);
    expect(g.onServerChanged).not.toHaveBeenCalled();
  });
});

/** A start harness: the session, loader and gate are stubs the test steers. */
function starter(opts: { hydrated: boolean; verdict?: Verdict; load?: () => Promise<void>; ensureFresh?: () => Promise<boolean> }) {
  const states: StartState[] = [];
  const session = { signedOut: false, ensureFresh: vi.fn(opts.ensureFresh ?? (async () => true)) };
  let hydrated = opts.hydrated;
  const loader = { hydrated: () => hydrated, load: vi.fn(opts.load ?? (async () => {})) };
  const gate = { check: vi.fn(async () => opts.verdict ?? "ok") };
  const start = createStart({ session, loader, gate }, (s) => states.push(s));
  return { start, states, session, loader, gate, setHydrated: (h: boolean) => (hydrated = h) };
}

describe("createStart", () => {
  it("hydrated: ready before the network answers, then ready when the load lands", async () => {
    const load = deferred<void>();
    const s = starter({ hydrated: true, load: () => load.promise });
    const run = s.start.run();
    expect(s.states).toEqual([{ status: "ready", offline: false }]);
    await settle();
    expect(s.loader.load).toHaveBeenCalledTimes(1);
    load.resolve();
    await run;
    expect(s.states.at(-1)).toEqual({ status: "ready", offline: false });
  });

  it("a network failure while hydrated stays ready, offline", async () => {
    const s = starter({ hydrated: true, load: async () => Promise.reject(new TypeError("offline")) });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await s.start.run();
    expect(s.states).toEqual([
      { status: "ready", offline: false },
      { status: "ready", offline: true },
    ]);
  });

  it("an unreachable session while hydrated stays ready, offline, without loading", async () => {
    const s = starter({ hydrated: true, ensureFresh: async () => Promise.reject(new TypeError("offline")) });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await s.start.run();
    expect(s.states.at(-1)).toEqual({ status: "ready", offline: true });
    expect(s.loader.load).not.toHaveBeenCalled();
  });

  it("a key check without a network answer while hydrated stays ready, offline, without loading", async () => {
    const s = starter({ hydrated: true, verdict: "unreachable" });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await s.start.run();
    expect(s.states.at(-1)).toEqual({ status: "ready", offline: true });
    expect(s.loader.load).not.toHaveBeenCalled();
  });

  it("a retry while offline doesn't hide the offline state before it answers", async () => {
    const s = starter({ hydrated: true, verdict: "unreachable" });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await s.start.run();
    s.states.length = 0;
    await s.start.run();
    expect(s.states).toEqual([{ status: "ready", offline: true }]);
  });

  it("not hydrated: loading, then the error page when the load fails, as before", async () => {
    const s = starter({ hydrated: false, load: async () => Promise.reject(new TypeError("offline")) });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await s.start.run();
    expect(s.states).toEqual([{ status: "loading" }, { status: "error", reload: false }]);
  });

  it("not hydrated: loading, then ready", async () => {
    const s = starter({ hydrated: false });
    await s.start.run();
    expect(s.states).toEqual([{ status: "loading" }, { status: "ready", offline: false }]);
  });

  it("unusable storage shows the error page, which reloads to retry, even when hydrated", async () => {
    const s = starter({ hydrated: true, verdict: "failed" });
    await s.start.run();
    expect(s.states.at(-1)).toEqual({ status: "error", reload: true });
    expect(s.loader.load).not.toHaveBeenCalled();
  });

  it("a server switch loads nothing and changes nothing: the page reloads", async () => {
    const s = starter({ hydrated: true, verdict: "switching" });
    await s.start.run();
    expect(s.states).toEqual([{ status: "ready", offline: false }]);
    expect(s.loader.load).not.toHaveBeenCalled();
  });

  it("a re-key during the check that emptied the mirror shows the error page if the load then fails", async () => {
    const s = starter({ hydrated: true, load: async () => Promise.reject(new TypeError("offline")) });
    s.gate.check.mockImplementation(async () => {
      s.setHydrated(false);
      return "ok";
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await s.start.run();
    expect(s.states.at(-1)).toEqual({ status: "error", reload: false });
  });

  it("a sign-out stops it quietly", async () => {
    const s = starter({ hydrated: true, load: async () => Promise.reject(new SignedOutError()) });
    await s.start.run();
    expect(s.states).toEqual([{ status: "ready", offline: false }]);
  });

  it("concurrent runs share one", async () => {
    const load = deferred<void>();
    const s = starter({ hydrated: true, load: () => load.promise });
    const a = s.start.run();
    const b = s.start.run();
    await settle();
    load.resolve();
    await Promise.all([a, b]);
    expect(s.loader.load).toHaveBeenCalledTimes(1);
  });
});

describe("a start from saved data, end to end", () => {
  const list = (id: string): FeedChange => ({ kind: "list", id, seq: 1, deleted: false, data: { name: id } as never });
  const page = (changes: FeedChange[], cursor: string): FeedPage => ({ cursor, has_more: false, changes, backfill: { remaining: 0, failing: 0 } });
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

  function server() {
    const paths: string[] = [];
    const api: ApiFetch = async (path) => {
      paths.push(path);
      if (path === "sync/info") return json({ server_id: "s", timezone: "UTC", capabilities: {} });
      return json(page([list("new")], "8"));
    };
    return { api, paths };
  }

  it("an online start whose check matched pulls from the saved cursor", async () => {
    const { api, paths } = server();
    const store = new MirrorStore();
    const loader = createLoader(api, store, { signedOut: false }, memoryStorage(), { cursor: "7", complete: true, rows: [list("saved")], info: null });
    const opened = fakeOpened();
    opened.settle({ status: "same" });
    const gate = createStorageGate({ opened, online: new EventTarget(), onRekeyed: () => loader.discardSaved(), onServerChanged: () => {} });
    const states: StartState[] = [];
    await createStart({ session: { signedOut: false, ensureFresh: async () => true }, loader, gate }, (s) => states.push(s)).run();
    expect(paths).toEqual(["sync/info", "sync/changes?scope=active&limit=1000&cursor=7"]);
    expect(store.lists().map((l) => l.id).sort()).toEqual(["new", "saved"]);
    expect(states).toEqual([
      { status: "ready", offline: false },
      { status: "ready", offline: false },
    ]);
  });

  it("an offline start whose check comes back re-keyed empties the mirror and pulls in full", async () => {
    const { api, paths } = server();
    const store = new MirrorStore();
    const loader = createLoader(api, store, { signedOut: false }, memoryStorage(), { cursor: "7", complete: true, rows: [list("saved")], info: null });
    const opened = fakeOpened(() => ({ status: "rekeyed" }));
    const gate = createStorageGate({ opened, online: new EventTarget(), onRekeyed: () => loader.discardSaved(), onServerChanged: () => {} });
    await createStart({ session: { signedOut: false, ensureFresh: async () => true }, loader, gate }, () => {}).run();
    expect(paths).toEqual(["sync/info", "sync/changes?scope=active&limit=1000"]);
    expect(store.lists().map((l) => l.id)).toEqual(["new"]);
  });
});

function prefsStub(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
  };
}

describe("leaveOldServer", () => {
  function recorder() {
    const calls: string[] = [];
    const prefs = prefsStub();
    const deps = {
      outbox: { halt: () => (calls.push("halt"), 0) },
      uploads: { drop: () => (calls.push("drop uploads"), 0) },
      store: { clear: () => void calls.push("clear store") },
      opened: { acknowledgeWrongServer: () => void calls.push("acknowledge") },
      prefs: {
        ...prefs,
        setItem: (k: string, v: string) => {
          calls.push(`remember ${v}`);
          prefs.setItem(k, v);
        },
      },
      reload: () => void calls.push("reload"),
    };
    return { calls, deps, prefs };
  }

  it("drops the old server's state from memory before acknowledging, then reloads", () => {
    const r = recorder();
    leaveOldServer(r.deps, 3);
    expect(r.calls).toEqual(["halt", "drop uploads", "clear store", "remember 3", "acknowledge", "reload"]);
    expect(r.prefs.data.get(DROPPED_EDITS_PREF)).toBe("3");
  });

  it("remembers an unknown count as unknown, and nothing for none", () => {
    const unknown = recorder();
    leaveOldServer(unknown.deps, null);
    expect(unknown.prefs.data.get(DROPPED_EDITS_PREF)).toBe("unknown");
    const none = recorder();
    leaveOldServer(none.deps, 0);
    expect(none.prefs.data.has(DROPPED_EDITS_PREF)).toBe(false);
  });

  it("still reloads when prefs throw", () => {
    const r = recorder();
    r.deps.prefs.setItem = () => {
      throw new Error("blocked");
    };
    leaveOldServer(r.deps, 1);
    expect(r.calls.at(-1)).toBe("reload");
  });
});

describe("takeDroppedEditsText", () => {
  it("says how many edits were discarded, once", () => {
    const prefs = prefsStub({ [DROPPED_EDITS_PREF]: "2" });
    expect(takeDroppedEditsText(prefs)).toBe("2 changes weren't saved.");
    expect(takeDroppedEditsText(prefs)).toBeNull();
  });

  it("says they were discarded when the count is unknown", () => {
    expect(takeDroppedEditsText(prefsStub({ [DROPPED_EDITS_PREF]: "unknown" }))).toBe("Unsent edits from another server were discarded.");
  });

  it("is null with nothing remembered, no prefs, prefs that throw, or a value it can't read", () => {
    expect(takeDroppedEditsText(prefsStub())).toBeNull();
    expect(takeDroppedEditsText(null)).toBeNull();
    const throwing = { getItem: () => { throw new Error("blocked"); }, setItem: () => {}, removeItem: () => {} };
    expect(takeDroppedEditsText(throwing)).toBeNull();
    const odd = prefsStub({ [DROPPED_EDITS_PREF]: "lots" });
    expect(takeDroppedEditsText(odd)).toBeNull();
    expect(odd.data.has(DROPPED_EDITS_PREF)).toBe(false);
  });
});

describe("dropped uploads at a takeover", () => {
  it("remembers the count under potem.dropped_uploads, adding to one not yet shown, and nothing for none", () => {
    expect(DROPPED_UPLOADS_PREF).toBe("potem.dropped_uploads");
    const prefs = prefsStub();
    rememberDroppedUploads(prefs, 0);
    expect(prefs.data.has(DROPPED_UPLOADS_PREF)).toBe(false);
    rememberDroppedUploads(prefs, 2);
    expect(prefs.data.get(DROPPED_UPLOADS_PREF)).toBe("2");
    rememberDroppedUploads(prefs, 1);
    expect(prefs.data.get(DROPPED_UPLOADS_PREF)).toBe("3");
  });

  it("never throws, with no prefs or prefs that throw", () => {
    const throwing = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => {} };
    expect(() => rememberDroppedUploads(throwing, 1)).not.toThrow();
    expect(() => rememberDroppedUploads(null, 1)).not.toThrow();
  });

  it("the next start reads it once, as droppedUploadsText says it", () => {
    const one = prefsStub({ [DROPPED_UPLOADS_PREF]: "1" });
    expect(takeDroppedUploadsText(one)).toBe("1 file wasn't uploaded.");
    expect(one.data.has(DROPPED_UPLOADS_PREF)).toBe(false);
    expect(takeDroppedUploadsText(one)).toBeNull();
    expect(takeDroppedUploadsText(prefsStub({ [DROPPED_UPLOADS_PREF]: "3" }))).toBe("3 files weren't uploaded.");
  });

  it("is null with nothing remembered, no prefs, or a value it can't read, which it removes", () => {
    expect(takeDroppedUploadsText(prefsStub())).toBeNull();
    expect(takeDroppedUploadsText(null)).toBeNull();
    const odd = prefsStub({ [DROPPED_UPLOADS_PREF]: "lots" });
    expect(takeDroppedUploadsText(odd)).toBeNull();
    expect(odd.data.has(DROPPED_UPLOADS_PREF)).toBe(false);
  });
});

describe("an offline start and its saved deadlines", () => {
  const list = (id: string): FeedChange => ({ kind: "list", id, seq: 1, deleted: false, data: { name: id } as never });
  const mutation: Mutation = { id: "m1", at: "2026-11-26T09:00:00.000Z", op: "task.update", sid: "t1", fields: { title: "Saved" } };
  const NOW = Date.parse("2026-11-29T12:00:00Z");

  async function opened(over: { offline: boolean; deadlines?: unknown; network?: KeyCheck }) {
    const storage = memoryStorage();
    if (over.deadlines !== undefined) await storage.setMeta("deadlines", JSON.stringify(over.deadlines));
    await storage.setMeta("info", JSON.stringify({ serverId: "s", timezone: "UTC", capabilities: {} }));
    return {
      storage,
      offline: over.offline,
      saved: { cursor: "7", complete: true, rows: [list("saved")], outbox: [{ mutation, state: "unsent" as const }] },
      // What the network says when the start asks: by default, nothing.
      recheck: vi.fn(async (): Promise<KeyCheck> => over.network ?? { status: "unchecked", cause: "network" }),
    };
  }

  it("an offline start inside its deadlines hydrates", async () => {
    const o = await opened({ offline: true, deadlines: { endsAt: NOW + 1000, idleEnd: NOW + 1000, idleMs: 1000 } });
    const r = await readSavedStart(o, NOW);
    expect(r.lapsed).toBe(false);
    expect(r.saved?.rows).toHaveLength(1);
    expect(r.saved?.info).not.toBeNull();
    expect(r.outbox).toHaveLength(1);
  });

  it("an offline start with no saved deadlines and no answer is lapsed: nothing says the session is live", async () => {
    const o = await opened({ offline: true });
    const r = await readSavedStart(o, NOW);
    expect(o.recheck).toHaveBeenCalled();
    expect(r.lapsed).toBe(true);
    expect(r.saved).toBeUndefined();
    expect(r.outbox).toHaveLength(1);
  });

  it("an offline start with unreadable deadlines is lapsed too", async () => {
    const r = await readSavedStart(await opened({ offline: true, deadlines: "soon" }), NOW);
    expect(r.lapsed).toBe(true);
    expect(r.saved).toBeUndefined();
  });

  it("an offline start inside its deadlines doesn't ask the network before it shows the rows", async () => {
    const o = await opened({ offline: true, deadlines: { endsAt: NOW + 1000, idleEnd: NOW + 1000, idleMs: 1000 } });
    await readSavedStart(o, NOW);
    expect(o.recheck).not.toHaveBeenCalled();
  });

  for (const status of ["same", "rekeyed"] as const) {
    it(`a start past its deadlines whose session answers (${status}) is not lapsed, and starts without the rows`, async () => {
      const o = await opened({ offline: true, deadlines: { endsAt: NOW - 1, idleEnd: NOW - 1, idleMs: 1000 }, network: { status } });
      const r = await readSavedStart(o, NOW);
      expect(r.lapsed).toBe(false);
      // Not shown before the network: the loader pulls in full and resets the stored rows.
      expect(r.saved).toBeUndefined();
      expect(r.outbox).toHaveLength(1);
    });
  }

  for (const network of [{ status: "unchecked", cause: "server" }, { status: "failed" }, { status: "wrong_server", from: "a", to: "b", unsent: 0, switched: true }] as KeyCheck[]) {
    it(`a start past its deadlines is lapsed when the check says ${network.status}${"cause" in network ? ` (${network.cause})` : ""}`, async () => {
      const o = await opened({ offline: true, deadlines: { endsAt: NOW - 1, idleEnd: NOW - 1, idleMs: 1000 }, network });
      expect((await readSavedStart(o, NOW)).lapsed).toBe(true);
    });
  }

  it("an online start ignores the deadlines: the BFF has just answered", async () => {
    const r = await readSavedStart(await opened({ offline: false, deadlines: { endsAt: NOW - 1, idleEnd: NOW - 1, idleMs: 1000 } }), NOW);
    expect(r.lapsed).toBe(false);
    expect(r.saved?.rows).toHaveLength(1);
  });

  it("an offline start past its deadline shows the lapsed screen and no rows", async () => {
    const o = await opened({ offline: true, deadlines: { endsAt: NOW + 1000, idleEnd: NOW, idleMs: 1000 } });
    const r = await readSavedStart(o, NOW);
    expect(r.lapsed).toBe(true);

    const store = new MirrorStore();
    const session = createSessionClient(async () => new Response(null, { status: 500 }), { store, locks: null, channel: null });
    const loader = createLoader(async () => new Response(null, { status: 500 }), store, session, o.storage, r.saved);
    const editing = createEditing({
      api: async () => new Response(null, { status: 500 }),
      store,
      loader,
      session,
      prefs: null,
      syncStorage: o.storage,
      upload: async () => new Response(null, { status: 500 }),
      initial: r.outbox,
      ready: () => new Promise<void>(() => {}),
    });
    // main.tsx ends the session after editing is listening, so the count is kept.
    session.markSignedOut("expired");

    expect(loader.hydrated()).toBe(false);
    expect(store.lists()).toEqual([]);
    expect(session.signOutReason).toBe("expired");
    expect(editing.lapsedEdits()).toBe(1);
    expect(r.saved).toBeUndefined();
    expect(r.outbox).toHaveLength(1); // kept for the next sign-in
  });
});

describe("retryUnfinishedStart", () => {
  function page(failures: number) {
    let verdicts = 0;
    const gate = { check: vi.fn(async (): Promise<Verdict> => (++verdicts <= failures ? "unreachable" : "ok")) };
    const shown: StartState[] = [];
    const starter = createStart(
      { session: { ensureFresh: async () => true, signedOut: false }, loader: { load: async () => {}, hydrated: () => true }, gate },
      (st) => shown.push(st),
    );
    const doc = Object.assign(new EventTarget(), {
      visibilityState: "visible" as DocumentVisibilityState,
      show(v: DocumentVisibilityState) {
        doc.visibilityState = v;
        doc.dispatchEvent(new Event("visibilitychange"));
      },
    });
    const unfinished = () => {
      const last = shown.at(-1);
      return last?.status === "ready" && last.offline;
    };
    return { gate, shown, starter, doc, unfinished };
  }

  it("a hydrated page whose start failed tries again every 30 s while visible, and stops once it is ready", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const p = page(2);
      await p.starter.run();
      expect(p.shown.at(-1)).toEqual({ status: "ready", offline: true });
      const stop = retryUnfinishedStart(p.starter, p.doc, p.unfinished);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(p.gate.check).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(p.gate.check).toHaveBeenCalledTimes(2);
      expect(p.shown.at(-1)).toEqual({ status: "ready", offline: true });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(p.gate.check).toHaveBeenCalledTimes(3);
      expect(p.shown.at(-1)).toEqual({ status: "ready", offline: false });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(p.gate.check).toHaveBeenCalledTimes(3);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits while hidden, and tries at once on becoming visible after 30 s", async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const p = page(5);
      await p.starter.run();
      const stop = retryUnfinishedStart(p.starter, p.doc, p.unfinished);
      p.doc.show("hidden");
      await vi.advanceTimersByTimeAsync(90_000);
      expect(p.gate.check).toHaveBeenCalledTimes(1);
      p.doc.show("visible");
      await vi.advanceTimersByTimeAsync(0);
      expect(p.gate.check).toHaveBeenCalledTimes(2);
      stop();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(p.gate.check).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("reconnect", () => {
  const list = (id: string): FeedChange => ({ kind: "list", id, seq: 1, deleted: false, data: { name: id } as never });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  it("a ready page that isn't hydrated stays ready when a pull fails and the window regains focus", async () => {
    let failing = false;
    const api: ApiFetch = async (path) => {
      if (failing) return json({}, 503);
      if (path === "sync/info") return json({ server_id: "s", timezone: "UTC", capabilities: {} });
      return json({ cursor: "1", has_more: false, changes: [list("a")], backfill: { remaining: 0, failing: 0 } });
    };
    const store = new MirrorStore();
    const loader = createLoader(api, store, { signedOut: false }, memoryStorage()); // a first session: nothing saved
    expect(loader.hydrated()).toBe(false);
    const states: StartState[] = [];
    const start = createStart({ session: { signedOut: false, ensureFresh: async () => true }, loader, gate: { check: async () => "ok" } }, (s) => states.push(s));
    await start.run();
    expect(states.at(-1)).toEqual({ status: "ready", offline: false });
    const shown = states.length;

    failing = true;
    await expect(loader.reload()).rejects.toThrow();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const run = vi.fn(() => void start.run());
    reconnect({ startUnfinished: false, start: run, reload: () => loader.reload(), flush: async () => {} }); // focus
    await settle();
    expect(run).not.toHaveBeenCalled();
    expect(states).toHaveLength(shown); // no "loading", no error page
    expect(store.lists().map((l) => l.id)).toEqual(["a"]);
    expect(warn).toHaveBeenCalled();
  });

  it("a start that never finished runs again", () => {
    const start = vi.fn();
    const reload = vi.fn(async () => {});
    reconnect({ startUnfinished: true, start, reload, flush: async () => {} });
    expect(start).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });

  it("pulls when the start finished", () => {
    const start = vi.fn();
    const reload = vi.fn(async () => {});
    reconnect({ startUnfinished: false, start, reload, flush: async () => {} });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
  });

  it("sends waiting edits at once, whether or not the start finished", () => {
    for (const startUnfinished of [true, false]) {
      const flush = vi.fn(async () => {});
      reconnect({ startUnfinished, start: () => {}, reload: async () => {}, flush });
      expect(flush).toHaveBeenCalledTimes(1);
    }
  });
});

describe("afterHello", () => {
  it("runs an unfinished start again and sends waiting edits", () => {
    const start = vi.fn();
    const flush = vi.fn(async () => {});
    afterHello({ startUnfinished: true, start, flush });
    expect(start).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("only sends waiting edits when the start finished: the hello pulls on its own", () => {
    const start = vi.fn();
    const flush = vi.fn(async () => {});
    afterHello({ startUnfinished: false, start, flush });
    expect(start).not.toHaveBeenCalled();
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it("logs a failed send rather than rejecting", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    afterHello({ startUnfinished: false, start: () => {}, flush: async () => Promise.reject(new Error("x")) });
    await settle();
    expect(warn).toHaveBeenCalled();
  });
});

describe("what a failed start says about the connection", () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const list = (id: string): FeedChange => ({ kind: "list", id, seq: 1, deleted: false, data: { name: id } as never });

  function page(over: {
    api?: ApiFetch;
    ensureFresh?: () => Promise<boolean>;
    gate?: { check: () => Promise<Verdict>; cause?: () => "network" | "server" };
  }) {
    const win = Object.assign(new EventTarget(), { navigator: { onLine: true } });
    const connectivity = createConnectivity({ win });
    const api: ApiFetch = over.api ?? (async () => json({}));
    const store = new MirrorStore();
    // Saved rows, so the page is hydrated and the failed start leaves it showing them, offline.
    const loader = createLoader(api, store, { signedOut: false }, memoryStorage(), { cursor: "1", complete: true, rows: [list("saved")], info: null });
    const states: StartState[] = [];
    const start = createStart(
      {
        session: { signedOut: false, ensureFresh: over.ensureFresh ?? (async () => true) },
        loader,
        gate: over.gate ?? { check: async () => "ok" },
        report: (kind) => connectivity.reportPull(kind),
      },
      (s) => states.push(s),
    );
    return { connectivity, start, states };
  }

  it("a start whose /sync/info answers 503 shows the server line and keeps files enabled", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const p = page({ api: async () => json({}, 503) });
    await p.start.run();
    expect(p.states.at(-1)).toEqual({ status: "ready", offline: true });
    expect(p.connectivity.state()).toBe("server");
    expect(networkUp(p.connectivity.state())).toBe(true);
  });

  it("a start whose fetch rejects shows the offline line and disables files", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const p = page({
      api: async () => {
        throw new TypeError("Failed to fetch");
      },
    });
    await p.start.run();
    expect(p.connectivity.state()).toBe("offline");
    expect(networkUp(p.connectivity.state())).toBe(false);
  });

  it("a storage check the server never answered reads as the server, one nothing answered as the network", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const server = page({ gate: { check: async () => "unreachable", cause: () => "server" } });
    await server.start.run();
    expect(server.connectivity.state()).toBe("server");
    const network = page({ gate: { check: async () => "unreachable", cause: () => "network" } });
    await network.start.run();
    expect(network.connectivity.state()).toBe("offline");
  });

  it("a session check that got a 502 reads as the server, one that got nothing as the network", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const server = page({
      ensureFresh: async () => {
        throw new Error("session refresh failed: 502 upstream_unavailable");
      },
    });
    await server.start.run();
    expect(server.connectivity.state()).toBe("server");
    const network = page({
      ensureFresh: async () => {
        throw new NetworkError(new TypeError("Failed to fetch"));
      },
    });
    await network.start.run();
    expect(network.connectivity.state()).toBe("offline");
  });

  it("failureKind: only the network's own errors are the network", () => {
    expect(failureKind(new NetworkError(new Error("x")))).toBe("network");
    expect(failureKind(new TypeError("x is not a function"))).toBe("server");
    expect(failureKind(new Error("boom"))).toBe("server");
  });

  it("a gate's own check() is unreachable with the check's cause", async () => {
    const opened = fakeOpened(() => ({ status: "unchecked", cause: "server" }));
    const gate = createStorageGate({ opened, online: new EventTarget(), onRekeyed: () => {}, onServerChanged: () => {} });
    expect(await gate.check()).toBe("unreachable");
    expect(gate.cause()).toBe("server");
  });
});
