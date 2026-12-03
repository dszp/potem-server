import { describe, expect, it, vi } from "vitest";
import type { FeedChange, FeedList, FeedTask } from "../sync/feed.ts";
import type { Mutation, SendResult } from "../sync/mutation.ts";
import { type StoredMutation, type SyncStorage, memoryStorage as memorySyncStorage } from "../sync/storage.ts";
import { MirrorStore } from "../sync/store.ts";
import { CLIENT_ID_KEY, MutationsHttpError, createEditing, flushWithin, mayReloadSilently, sendMutations, warnOnLeave, watchOnline } from "./editing.ts";
import { type ApiFetch, type SignOutReason, SignedOutError } from "./host.ts";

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
const task = (id: string, over: Partial<FeedTask> = {}): FeedChange => ({
  kind: "task", id, seq: 1, deleted: false, data: taskData(over), field_clock: {},
});
const list = (id: string, over: Partial<FeedList> = {}): FeedChange => ({
  kind: "list", id, seq: 1, deleted: false, data: listData(over),
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const applied = (batch: Mutation[]): SendResult => ({
  cursor: "c",
  results: batch.map((m) => ({ id: m.id, status: "applied" as const })),
});

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: vi.fn((k: string) => data.get(k) ?? null),
    setItem: vi.fn((k: string, v: string) => void data.set(k, v)),
    removeItem: vi.fn((k: string) => void data.delete(k)),
  };
}

/** A session stand-in: end(reason) runs the listeners, as endSession does. */
function fakeSession() {
  const listeners: Array<(reason: SignOutReason) => void> = [];
  return {
    signOutReason: null as SignOutReason | null,
    onSignedOut(cb: (reason: SignOutReason) => void) {
      listeners.push(cb);
      return () => void listeners.splice(listeners.indexOf(cb), 1);
    },
    end(reason: SignOutReason) {
      if (this.signOutReason !== null) return;
      this.signOutReason = reason;
      for (const cb of [...listeners]) cb(reason);
    },
  };
}

interface Posted {
  path: string;
  method?: string;
  body: { client_id: string; mutations: Mutation[] };
}

function setup(
  opts: {
    answer?: (body: Posted["body"]) => Response | Promise<Response>;
    prefs?: ReturnType<typeof memoryStorage> | null;
    syncStorage?: SyncStorage;
    pull?: (store: MirrorStore) => void;
    upload?: (taskId: string) => Promise<Response>;
    initial?: readonly StoredMutation[];
    ready?: () => Promise<void>;
    /** The session ended before editing was created. */
    endedBefore?: SignOutReason;
  } = {},
) {
  const store = new MirrorStore();
  store.applyPage([list("L1"), list("DEF", { wellknown: "defaultList" }), task("t1")]);
  const posted: Posted[] = [];
  const answer = opts.answer ?? ((b) => json(applied(b.mutations)));
  const api: ApiFetch = async (path, init) => {
    const body = JSON.parse(String(init?.body ?? "null")) as Posted["body"];
    posted.push({ path, method: init?.method, body });
    return answer(body);
  };
  let today = "2026-11-26";
  const pulledHooks = new Set<() => void>();
  // A pull from anywhere (push, poll, focus, the outbox) ends by running the hooks, as createLoader's does.
  const loader = {
    today: vi.fn(() => today),
    pullAfter: vi.fn(async () => {
      opts.pull?.(store);
      for (const fn of [...pulledHooks]) fn();
    }),
    info: () => null,
    onPulled: (fn: () => void) => (pulledHooks.add(fn), () => void pulledHooks.delete(fn)),
  };
  const pulledElsewhere = (changes: FeedChange[]) => {
    store.applyPage(changes);
    for (const fn of [...pulledHooks]) fn();
  };
  const session = fakeSession();
  if (opts.endedBefore) session.end(opts.endedBefore);
  const storage = opts.prefs === undefined ? memoryStorage() : opts.prefs;
  let n = 0;
  const editing = createEditing({
    api,
    store,
    loader,
    session,
    prefs: storage,
    syncStorage: opts.syncStorage ?? memorySyncStorage(),
    random: () => `u${++n}`,
    now: () => new Date("2026-11-27T12:00:00.000Z"),
    schedule: () => () => {}, // timers never fire; tests flush
    upload: (req) => (opts.upload ? opts.upload(req.taskId) : new Promise<Response>(() => {})), // default: never answers
    initial: opts.initial,
    ready: opts.ready,
  });
  return { store, posted, loader, session, storage, editing, pulledElsewhere, setToday: (d: string) => (today = d) };
}

describe("createEditing: send", () => {
  it("posts {client_id, mutations} to sync/mutations", async () => {
    const { editing, posted } = setup();
    editing.edits.setCompleted("t1", true);
    await editing.outbox.flush();
    expect(posted).toHaveLength(1);
    expect(posted[0]!.path).toBe("sync/mutations");
    expect(posted[0]!.method).toBe("POST");
    expect(posted[0]!.body.client_id).toMatch(/^web-/);
    expect(posted[0]!.body.mutations).toEqual([
      { id: expect.any(String), at: "2026-11-27T12:00:00.000Z", op: "task.update", sid: "t1", fields: { status: "completed" } },
    ]);
    expect(editing.outbox.pending()).toEqual([]);
  });

  it("pulls after an answered batch with a pull that starts after the answer", async () => {
    const { editing, loader } = setup();
    editing.edits.rename("t1", "New");
    await editing.outbox.flush();
    expect(loader.pullAfter).toHaveBeenCalledTimes(1);
  });
});

describe("createEditing: sync storage", () => {
  it("writes each edit to the sync storage as unsent", async () => {
    const kept = memorySyncStorage();
    const { editing } = setup({ syncStorage: kept });
    editing.edits.rename("t1", "A");
    await new Promise<void>((r) => setTimeout(r, 0));
    expect((await kept.load()).outbox.map((m) => m.state)).toEqual(["unsent"]);
  });

  it("warns on a failed write and still sends the edit", async () => {
    const boom = new Error("disk full");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { editing, posted } = setup({ syncStorage: { ...memorySyncStorage(), commit: () => Promise.reject(boom) } });
      editing.edits.rename("t1", "B");
      await editing.outbox.flush();
      expect(posted).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith("outbox storage write failed", boom);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("createEditing: a start from saved data", () => {
  const restored: Mutation = { id: "saved-1", at: "2026-11-26T09:00:00.000Z", op: "task.update", sid: "t1", fields: { title: "Saved" } };

  it("restored unsent edits show in the overlay and send", async () => {
    const { editing, store, posted } = setup({ initial: [{ mutation: restored, state: "unsent" }] });
    expect(store.task("t1")?.title).toBe("Saved");
    expect(editing.unsent()).toBe(1);
    await editing.outbox.flush();
    expect(posted.map((p) => p.body.mutations.map((m) => m.id))).toEqual([["saved-1"]]);
  });

  it("sends nothing until ready() resolves", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const { editing, posted } = setup({ initial: [{ mutation: restored, state: "unsent" }], ready: () => gate });
    editing.edits.rename("t1", "Newer");
    const flushed = editing.outbox.flush();
    await new Promise((r) => setTimeout(r, 0));
    expect(posted).toEqual([]);
    open();
    await flushed;
    expect(posted.map((p) => p.body.mutations.map((m) => [m.id, m.fields]))).toEqual([
      [
        ["saved-1", { title: "Saved" }],
        [expect.any(String), { title: "Newer" }],
      ],
    ]);
  });

  it("holds uploads until ready() resolves", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const sent: string[] = [];
    const { editing } = setup({
      ready: () => gate,
      upload: async (taskId) => {
        sent.push(taskId);
        return new Promise<Response>(() => {});
      },
    });
    editing.uploads.add("t1", new File(["x"], "a.txt"));
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual([]);
    open();
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toEqual(["t1"]);
  });
});

describe("createEditing: client_id", () => {
  it("is made once as web-<uuid>, kept in potem.client_id, and reused", async () => {
    const storage = memoryStorage();
    const first = setup({ prefs: storage });
    first.editing.edits.rename("t1", "A");
    await first.editing.outbox.flush();
    const id = first.posted[0]!.body.client_id;
    expect(id).toMatch(/^web-u\d+$/);
    expect(storage.data.get(CLIENT_ID_KEY)).toBe(id);
    expect(storage.setItem).toHaveBeenCalledTimes(1);

    const second = setup({ prefs: storage });
    second.editing.edits.rename("t1", "B");
    await second.editing.outbox.flush();
    expect(second.posted[0]!.body.client_id).toBe(id);
    expect(storage.setItem).toHaveBeenCalledTimes(1);
  });

  it("replaces a stored value that isn't a web- id", async () => {
    const storage = memoryStorage({ [CLIENT_ID_KEY]: "mac-123" });
    const { editing, posted } = setup({ prefs: storage });
    editing.edits.rename("t1", "A");
    await editing.outbox.flush();
    expect(posted[0]!.body.client_id).toMatch(/^web-/);
    expect(storage.data.get(CLIENT_ID_KEY)).toBe(posted[0]!.body.client_id);
  });

  it("works for the page when storage throws or is missing", async () => {
    const broken = {
      data: new Map<string, string>(),
      getItem: vi.fn(() => {
        throw new Error("SecurityError");
      }),
      setItem: vi.fn(() => {
        throw new Error("QuotaExceededError");
      }),
      removeItem: vi.fn(),
    };
    for (const storage of [broken, null]) {
      const { editing, posted } = setup({ prefs: storage });
      editing.edits.rename("t1", "A");
      editing.edits.rename("t1", "B");
      await editing.outbox.flush();
      expect(posted[0]!.body.client_id).toMatch(/^web-/);
    }
  });
});

describe("createEditing: errors", () => {
  it.each([400, 403, 413, 415])("HTTP %i is permanent: the single refused edit leaves through a notice", async (status) => {
    const { editing } = setup({ answer: () => json({ error: "bad" }, status) });
    editing.edits.rename("t1", "A");
    await editing.outbox.flush();
    expect(editing.outbox.pending()).toEqual([]);
    expect(editing.notices.list()).toEqual([
      { id: expect.any(Number), op: "task.update", sid: "t1", error: "refused", mutationId: expect.any(String) },
    ]);
  });

  it.each([500, 502, 429])("HTTP %i is not permanent: the edit stays queued", async (status) => {
    const { editing } = setup({ answer: () => json({}, status) });
    editing.edits.rename("t1", "A");
    await editing.outbox.flush();
    expect(editing.outbox.pending()).toHaveLength(1);
    expect(editing.notices.list()).toEqual([]);
  });

  it("a request that timed out is retried: the edit stays queued, with no notice", async () => {
    const { editing } = setup({
      answer: () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
    });
    editing.edits.rename("t1", "A");
    await editing.outbox.flush();
    expect(editing.outbox.pending()).toHaveLength(1);
    expect(editing.notices.list()).toEqual([]);
  });

  it("sendMutations throws a MutationsHttpError carrying the status of a non-OK answer", async () => {
    const api: ApiFetch = async () => json({ error: "too big" }, 413);
    const err = await sendMutations(api, "web-1", []).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MutationsHttpError);
    expect((err as MutationsHttpError).status).toBe(413);
  });

  it("sendMutations logs each sent edit's id, op and the server's answer", async () => {
    const batch = [
      { id: "m1", at: "2026-11-29T00:00:00.000Z", op: "task.update", sid: "t1", fields: { title: "A" } },
      { id: "m2", at: "2026-11-29T00:00:00.000Z", op: "task.delete", sid: "t2" },
      { id: "m3", at: "2026-11-29T00:00:00.000Z", op: "task.delete", sid: "t3" },
    ] as unknown as Parameters<typeof sendMutations>[2];
    const api: ApiFetch = async () =>
      json({ cursor: "c", results: [{ id: "m1", status: "applied" }, { id: "m2", status: "rejected", error: "deleted" }] });
    const log = vi.fn();
    await sendMutations(api, "web-1", batch, log);
    expect(log).toHaveBeenCalledWith("Potem sync: sent 3 edits", [
      "m1 task.update applied",
      "m2 task.delete rejected deleted",
      "m3 task.delete no answer",
    ]);
  });

  it("sendMutations logs the HTTP status when the batch is refused", async () => {
    const batch = [{ id: "m1", at: "2026-11-29T00:00:00.000Z", op: "task.delete", sid: "t1" }] as unknown as Parameters<
      typeof sendMutations
    >[2];
    const api: ApiFetch = async () => json({ error: "too big" }, 413);
    const log = vi.fn();
    await sendMutations(api, "web-1", batch, log).catch(() => {});
    expect(log).toHaveBeenCalledWith("Potem sync: sent 1 edit", ["m1 task.delete HTTP 413"]);
  });

  it("sendMutations returns the §5.3 body of an OK answer", async () => {
    const api: ApiFetch = async () => json({ cursor: "c", results: [] });
    await expect(sendMutations(api, "web-1", [])).resolves.toEqual({ cursor: "c", results: [] });
  });

  it("a SignedOutError stops the outbox and keeps the edits for the count", async () => {
    const { editing } = setup({
      answer: () => {
        throw new SignedOutError();
      },
    });
    editing.edits.rename("t1", "A");
    await editing.outbox.flush();
    expect(editing.outbox.pending()).toHaveLength(1);
    editing.edits.rename("t1", "B");
    await editing.outbox.flush();
    expect(editing.outbox.pending()).toHaveLength(2);
  });
});

describe("createEditing: overlay", () => {
  it("gives the store the pending edits with {today, defaultListId} on every outbox change", () => {
    const { editing, store } = setup();
    const spy = vi.spyOn(store, "setPending");
    editing.edits.rename("t1", "Shown at once");
    expect(spy).toHaveBeenLastCalledWith(editing.outbox.pending(), { today: "2026-11-26", defaultListId: "DEF" });
    expect(store.task("t1")?.title).toBe("Shown at once");
    expect(store.baseTask("t1")?.title).toBe("T");
  });

  it("refreshContext passes a new today to the store", () => {
    const { editing, store, setToday } = setup();
    editing.edits.rename("t1", "A");
    const spy = vi.spyOn(store, "setPending");
    setToday("2026-11-27");
    editing.refreshContext();
    expect(spy).toHaveBeenCalledWith(editing.outbox.pending(), { today: "2026-11-27", defaultListId: "DEF" });
  });

  it("refreshContext does nothing when neither today nor the default list changed", () => {
    const { editing, store } = setup();
    editing.edits.rename("t1", "A");
    const spy = vi.spyOn(store, "setPending");
    editing.refreshContext();
    expect(spy).not.toHaveBeenCalled();
  });

  it("follows the default list when the lists arrive after creation", () => {
    const store = new MirrorStore();
    const editing = createEditing({
      api: async () => json({}),
      store,
      loader: { today: () => "2026-11-26", pullAfter: async () => {}, info: () => null, onPulled: () => () => {} },
      session: fakeSession(),
      prefs: null,
      syncStorage: memorySyncStorage(),
      random: () => "u",
      now: () => new Date(),
      schedule: () => () => {},
      upload: () => new Promise<Response>(() => {}),
    });
    const spy = vi.spyOn(store, "setPending");
    store.applyPage([list("DEF", { wellknown: "defaultList" })]);
    expect(spy).toHaveBeenLastCalledWith(editing.outbox.pending(), { today: "2026-11-26", defaultListId: "DEF" });
  });
});

describe("createEditing: sign-out", () => {
  it("discards the outbox and keeps the count for the signed-out screen", () => {
    const { editing, session } = setup();
    expect(editing.discarded()).toBeNull();
    editing.edits.rename("t1", "A");
    editing.edits.setImportant("t1", true);
    session.end("signed_out");
    expect(editing.outbox.pending()).toEqual([]);
    expect(editing.discarded()).toBe(2);
  });

  it("the count is there for a signed-out listener registered later (the app's)", () => {
    const { editing, session } = setup();
    editing.edits.rename("t1", "A");
    let seen: number | null = null;
    session.onSignedOut(() => (seen = editing.discarded()));
    session.end("signed_out");
    expect(seen).toBe(1);
  });

  it("ignores edits made after sign-out: nothing is queued or sent", async () => {
    const { editing, session, posted } = setup();
    session.end("signed_out");
    editing.edits.rename("t1", "A");
    editing.edits.setMyDay("t1", true);
    expect(editing.outbox.pending()).toEqual([]);
    await editing.outbox.flush();
    expect(posted).toEqual([]);
    expect(editing.discarded()).toBe(0);
  });

  it("unsent() counts unsent edits and uploads, for the leave-page warning", () => {
    const { editing } = setup();
    expect(editing.unsent()).toBe(0);
    editing.uploads.add("t1", new File(["made-up"], "a.txt"));
    expect(editing.unsent()).toBe(1);
    editing.edits.rename("t1", "A");
    expect(editing.unsent()).toBe(2);
  });

  it("drops unsent uploads too and counts them with the edits", async () => {
    const { editing, session } = setup();
    editing.edits.rename("t1", "A");
    editing.uploads.add("t1", new File(["made-up"], "a.txt"));
    editing.uploads.add("t1", new File(["made-up"], "b.txt"));
    session.end("signed_out");
    expect(editing.uploads.pending()).toEqual([]);
    expect(editing.discarded()).toBe(3);
    expect(editing.uploads.add("t1", new File(["x"], "c.txt"))).toEqual({ refused: "stopped" });
  });

  it("sign-out counts the unsent edits, then erases the sync storage", async () => {
    const kept = memorySyncStorage();
    const countAtErase: (number | null)[] = [];
    const { editing, session } = setup({
      syncStorage: { ...kept, erase: () => (countAtErase.push(editing.discarded()), kept.erase()) },
    });
    editing.edits.rename("t1", "A");
    await new Promise<void>((r) => setTimeout(r, 0));
    expect((await kept.load()).outbox).toHaveLength(1);
    session.end("signed_out");
    expect(countAtErase).toEqual([1]);
    await new Promise<void>((r) => setTimeout(r, 0));
    expect((await kept.load()).outbox).toEqual([]);
  });

  it("a storage write refused after sign-out's erase is not reported", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { editing, session } = setup();
      editing.edits.rename("t1", "A");
      session.end("signed_out"); // discard() queues a drop that lands after the erase
      await new Promise<void>((r) => setTimeout(r, 0));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("warns when erasing the sync storage fails, and still counts", async () => {
    const boom = new Error("locked");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { editing, session } = setup({ syncStorage: { ...memorySyncStorage(), erase: () => Promise.reject(boom) } });
      editing.edits.rename("t1", "A");
      session.end("signed_out");
      expect(editing.discarded()).toBe(1);
      await new Promise<void>((r) => setTimeout(r, 0));
      expect(warn).toHaveBeenCalledWith("sync storage erase failed", boom);
    } finally {
      warn.mockRestore();
    }
  });

  it("counts zero when nothing was pending", () => {
    const { editing, session } = setup();
    session.end("signed_out");
    expect(editing.discarded()).toBe(0);
  });
});

describe("createEditing: handOver (another tab takes over)", () => {
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));

  it("keeps the stored edits, stops sending, and returns how many uploads it dropped", async () => {
    const kept = memorySyncStorage();
    const { editing, posted } = setup({ syncStorage: kept });
    editing.edits.rename("t1", "A");
    editing.uploads.add("t1", new File(["made-up"], "a.txt"));
    editing.uploads.add("t1", new File(["made-up"], "b.txt"));
    await tick();
    expect(editing.handOver()).toBe(2);
    expect(editing.uploads.pending()).toEqual([]);
    await editing.outbox.flush();
    expect(posted).toEqual([]);
    expect((await kept.load()).outbox.map((m) => m.state)).toEqual(["unsent"]);
  });

  it("a session end after it leaves storage alone: the database is the other tab's", async () => {
    for (const reason of ["signed_out", "expired"] as const) {
      const kept = memorySyncStorage();
      const calls: string[] = [];
      const syncStorage: SyncStorage = {
        ...kept,
        commit: (c) => (calls.push("commit"), kept.commit(c)),
        erase: () => (calls.push("erase"), kept.erase()),
      };
      const { editing, session } = setup({ syncStorage });
      editing.edits.rename("t1", "A");
      await tick();
      calls.length = 0;
      editing.handOver();
      session.end(reason);
      await tick();
      expect(calls, reason).toEqual([]);
      expect((await kept.load()).outbox, reason).toHaveLength(1);
    }
  });
});

describe("createEditing: an expired session", () => {
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));

  it("an expired session keeps the stored outbox and erases only the rows", async () => {
    const kept = memorySyncStorage();
    const { editing, session } = setup({ syncStorage: kept });
    await kept.commit({ rows: [list("L9")], cursor: "c1", complete: true });
    editing.edits.rename("t1", "A");
    await tick();
    expect((await kept.load()).rows).toHaveLength(1);
    session.end("expired");
    await tick();
    const after = await kept.load();
    expect(after.rows).toEqual([]);
    expect(after.outbox.map((m) => m.state)).toEqual(["unsent"]);
    expect(editing.outbox.pending()).toEqual([]);
    expect(editing.discarded()).toBe(1);
    expect(editing.lapsed()).toBe(true);
  });

  it("a session that expired before editing was created still resets the rows and counts the kept edits", async () => {
    const kept = memorySyncStorage();
    const saved: StoredMutation = { mutation: { id: "m1", at: "2026-11-27T09:00:00.000Z", op: "task.update", sid: "t1", fields: { title: "A" } }, state: "unsent" };
    await kept.commit({ rows: [list("L9")], cursor: "c1", complete: true, putMutations: [saved] });
    const { editing, posted } = setup({ syncStorage: kept, initial: [saved], endedBefore: "expired" });
    await tick();
    const after = await kept.load();
    expect(after.rows).toEqual([]);
    expect(after.complete).toBe(false);
    expect(after.outbox.map((m) => m.mutation.id)).toEqual(["m1"]);
    expect(editing.lapsedEdits()).toBe(1);
    expect(editing.discarded()).toBe(1);
    await editing.outbox.flush().catch(() => undefined);
    expect(posted).toEqual([]);
  });

  it("a session signed out before editing was created still erases the storage", async () => {
    const kept = memorySyncStorage();
    await kept.commit({ rows: [list("L9")], cursor: "c1", complete: true });
    const { editing } = setup({ syncStorage: kept, endedBefore: "signed_out" });
    await tick();
    expect(await kept.load()).toEqual({ cursor: null, complete: false, rows: [], outbox: [] });
    expect(editing.discarded()).toBe(0);
  });

  it("an expired session marks the sync incomplete, so the next start pulls in full instead of from the kept cursor", async () => {
    const kept = memorySyncStorage();
    const { session } = setup({ syncStorage: kept });
    await kept.commit({ rows: [list("L9")], cursor: "c1", complete: true });
    session.end("expired");
    await tick();
    const after = await kept.load();
    expect(after.rows).toEqual([]);
    expect(after.complete).toBe(false);
  });

  it("an explicit sign-out discards and erases everything", async () => {
    const kept = memorySyncStorage();
    const { editing, session } = setup({ syncStorage: kept });
    await kept.commit({ rows: [list("L9")] });
    editing.edits.rename("t1", "A");
    await tick();
    session.end("signed_out");
    await tick();
    const after = await kept.load();
    expect(after.rows).toEqual([]);
    expect(after.outbox).toEqual([]);
    expect(editing.discarded()).toBe(1);
    expect(editing.lapsed()).toBe(false);
  });

  it("drops unsent uploads and counts them apart from the kept edits", () => {
    const { editing, session } = setup();
    editing.edits.rename("t1", "A");
    editing.uploads.add("t1", new File(["made-up"], "a.txt"));
    editing.uploads.add("t1", new File(["made-up"], "b.txt"));
    session.end("expired");
    expect(editing.uploads.pending()).toEqual([]);
    expect(editing.lapsedEdits()).toBe(1);
    expect(editing.droppedUploads()).toBe(2);
    expect(editing.discarded()).toBe(3);
    expect(editing.lapsed()).toBe(true);
  });

  it("is not lapsed when only uploads were unsent: nothing will be sent", () => {
    const { editing, session } = setup();
    editing.uploads.add("t1", new File(["made-up"], "a.txt"));
    session.end("expired");
    expect(editing.lapsedEdits()).toBe(0);
    expect(editing.droppedUploads()).toBe(1);
    expect(editing.lapsed()).toBe(false);
  });

  it("still warns about a failed write after expiry: nothing was erased, so no refusal is expected", async () => {
    const boom = new Error("disk full");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const inner = memorySyncStorage();
      const { editing, session } = setup({ syncStorage: { ...inner, commit: (c) => (c.putMutations ? Promise.reject(boom) : inner.commit(c)) } });
      editing.edits.rename("t1", "A");
      session.end("expired");
      await tick();
      expect(warn).toHaveBeenCalledWith("outbox storage write failed", boom);
    } finally {
      warn.mockRestore();
    }
  });

  it("is not lapsed when nothing was unsent", () => {
    const { editing, session } = setup();
    expect(editing.lapsed()).toBe(false);
    session.end("expired");
    expect(editing.discarded()).toBe(0);
    expect(editing.lapsed()).toBe(false);
  });

  it("ignores edits made after expiry and sends nothing", async () => {
    const { editing, session, posted } = setup();
    session.end("expired");
    editing.edits.rename("t1", "A");
    await editing.outbox.flush();
    expect(posted).toEqual([]);
    expect(editing.discarded()).toBe(0);
  });

  it("warns when resetting the rows fails, and still counts", async () => {
    const boom = new Error("locked");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const inner = memorySyncStorage();
      const { editing, session } = setup({
        syncStorage: { ...inner, commit: (c) => (c.reset ? Promise.reject(boom) : inner.commit(c)) },
      });
      editing.edits.rename("t1", "A");
      await tick();
      session.end("expired");
      expect(editing.discarded()).toBe(1);
      await tick();
      expect(warn).toHaveBeenCalledWith("sync storage reset failed", boom);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("createEditing: uploads to a task the server doesn't have yet", () => {
  const tick = async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  };
  const answered = () => new Promise<Response>(() => {});

  it("holds the upload while the task's create is unsent, and sends it once a pull brings the task", async () => {
    const uploaded: string[] = [];
    let sid = "";
    const { editing } = setup({
      pull: (store) => store.applyPage([task(sid)]),
      upload: (taskId) => (uploaded.push(taskId), answered()),
    });
    sid = editing.edits.addTask("New", { view: "list", id: "L1" })!;
    expect(editing.uploads.add(sid, new File(["made-up"], "a.txt"))).toMatchObject({ state: "waiting" });
    await tick();
    expect(uploaded).toEqual([]);
    await editing.outbox.flush();
    await tick();
    expect(uploaded).toEqual([sid]);
  });

  it("fails the upload without sending it when the server rejects the task's create", async () => {
    const uploaded: string[] = [];
    const { editing } = setup({
      answer: (b) => json({ cursor: "c", results: b.mutations.map((m) => ({ id: m.id, status: "rejected", error: "list_excluded" })) }),
      upload: (taskId) => (uploaded.push(taskId), answered()),
    });
    const sid = editing.edits.addTask("New", { view: "list", id: "L1" })!;
    editing.uploads.add(sid, new File(["made-up"], "a.txt"));
    await editing.outbox.flush();
    await tick();
    expect(uploaded).toEqual([]);
    expect(editing.uploads.pending()).toMatchObject([{ taskId: sid, state: "failed", error: "unknown_task" }]);
  });

  it("fails the upload when the create was applied but the pull after it doesn't have the task", async () => {
    const uploaded: string[] = [];
    const { editing } = setup({ upload: (taskId) => (uploaded.push(taskId), answered()) });
    const sid = editing.edits.addTask("New", { view: "list", id: "L1" })!;
    editing.uploads.add(sid, new File(["made-up"], "a.txt"));
    await editing.outbox.flush();
    await tick();
    expect(uploaded).toEqual([]);
    expect(editing.uploads.pending()).toMatchObject([{ taskId: sid, state: "failed", error: "unknown_task" }]);
  });

  it("fails a held upload when a pull the outbox didn't start shows its task deleted elsewhere", async () => {
    const uploaded: string[] = [];
    const { editing, pulledElsewhere } = setup({
      // Offline: the first file's send throws and waits out a backoff that never ends here.
      upload: (taskId) => (uploaded.push(taskId), Promise.reject(new TypeError("Failed to fetch"))),
    });
    editing.uploads.add("t1", new File(["made-up"], "a.txt"));
    editing.uploads.add("t1", new File(["made-up"], "b.txt"));
    await tick();
    // A push or focus pull: another device deleted the task. Nothing was edited here.
    pulledElsewhere([{ kind: "task", id: "t1", seq: 2, deleted: true } as unknown as FeedChange]);
    await tick();
    expect(uploaded).toEqual(["t1"]);
    expect(editing.uploads.pending()[1]).toMatchObject({ name: "b.txt", state: "failed", error: "unknown_task" });
    expect(editing.unsent()).toBe(1);
  });

  it("keeps holding an upload when a pull that began before the create's answer ends after it", async () => {
    const uploaded: string[] = [];
    let sid = "";
    const { editing, loader, pulledElsewhere } = setup({
      pull: (store) => store.applyPage([task(sid)]),
      upload: (taskId) => (uploaded.push(taskId), answered()),
    });
    sid = editing.edits.addTask("New", { view: "list", id: "L1" })!;
    editing.uploads.add(sid, new File(["made-up"], "a.txt"));
    loader.pullAfter.mockImplementationOnce(async () => {
      // The create is answered; a push pull that started earlier lands now, without the task.
      expect(editing.outbox.unsent()).toEqual([]);
      pulledElsewhere([]);
      expect(editing.uploads.pending()).toMatchObject([{ state: "waiting" }]);
      // Then the outbox's own pull brings it.
      pulledElsewhere([task(sid)]);
    });
    await editing.outbox.flush();
    await tick();
    expect(uploaded).toEqual([sid]);
  });

  it("keeps holding an upload whose create is still unsent when an earlier batch's pull ends", async () => {
    const uploaded: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let sid = "";
    const { editing, loader } = setup({
      // Every pull but the first (below) brings the new task.
      pull: (store) => store.applyPage([task(sid)]),
      // The first batch (the rename) waits until released; the create goes after it.
      answer: async (b) => {
        if (b.mutations.some((m) => m.op === "task.update")) await gate;
        return json(applied(b.mutations));
      },
      upload: (taskId) => (uploaded.push(taskId), answered()),
    });
    editing.edits.rename("t1", "Renamed");
    const flushing = editing.outbox.flush();
    await tick();
    sid = editing.edits.addTask("New", { view: "list", id: "L1" })!;
    editing.uploads.add(sid, new File(["made-up"], "a.txt"));
    loader.pullAfter.mockImplementationOnce(async () => {
      // The rename's pull: the create is still in the queue.
      expect(editing.outbox.unsent().map((m) => m.op)).toContain("task.create");
    });
    release();
    await flushing;
    await tick();
    // Had the first pull failed it, the second pull couldn't have sent it.
    expect(loader.pullAfter).toHaveBeenCalledTimes(2);
    expect(uploaded).toEqual([sid]);
  });
});

describe("createEditing: notices", () => {
  it("a rejected edit becomes a notice naming the op; dismiss removes it", async () => {
    const { editing } = setup({
      answer: (b) => json({ cursor: "c", results: b.mutations.map((m) => ({ id: m.id, status: "rejected", error: "deleted" })) }),
    });
    const seen = vi.fn();
    editing.notices.subscribe(seen);
    editing.edits.remove("t1");
    await editing.outbox.flush();
    const [n] = editing.notices.list();
    expect(n).toEqual({ id: expect.any(Number), op: "task.delete", sid: "t1", error: "deleted", mutationId: expect.any(String) });
    expect(seen).toHaveBeenCalledTimes(1);
    editing.notices.dismiss(n!.id);
    expect(editing.notices.list()).toEqual([]);
    expect(seen).toHaveBeenCalledTimes(2);
  });
});

describe("createEditing: superseded and refused notes", () => {
  it("superseded_fields on an applied result become a notice naming the fields", async () => {
    const { editing } = setup({
      answer: (b) =>
        json({ cursor: "c", results: b.mutations.map((m) => ({ id: m.id, status: "applied", sid: m.sid, superseded_fields: ["title"] })) }),
    });
    editing.edits.rename("t1", "A");
    await editing.outbox.flush();
    expect(editing.notices.list()).toEqual([
      { id: expect.any(Number), op: "task.update", sid: "t1", error: "superseded", fields: ["title"], mutationId: expect.any(String) },
    ]);
  });

  it("a refused note keeps the text, so the notice can copy it", async () => {
    const { editing } = setup({
      answer: (b) => json({ cursor: "c", results: b.mutations.map((m) => ({ id: m.id, status: "rejected", error: "invalid_field:body" })) }),
    });
    editing.edits.setNotes("t1", "Line one\nLine two");
    await editing.outbox.flush();
    expect(editing.notices.list()).toEqual([
      { id: expect.any(Number), op: "task.update", sid: "t1", error: "invalid_field:body", recoverText: "Line one\nLine two", mutationId: expect.any(String) },
    ]);
  });

  it("a note too large to send keeps the text too", async () => {
    const { editing } = setup();
    const big = "x".repeat(200 * 1024);
    editing.edits.setNotes("t1", big);
    await editing.outbox.flush();
    expect(editing.notices.list()).toEqual([
      { id: expect.any(Number), op: "task.update", sid: "t1", error: "too_large", recoverText: big, mutationId: expect.any(String) },
    ]);
  });

  it("a note that can't be saved here (task gone) becomes a notice carrying the typed text", () => {
    const { editing } = setup();
    editing.edits.setNotes("gone", "My typed note");
    expect(editing.outbox.pending()).toEqual([]);
    expect(editing.notices.list()).toEqual([
      { id: expect.any(Number), op: "task.update", sid: "gone", error: "note_changed", recoverText: "My typed note" },
    ]);
  });

  it("a refused edit that emptied the note has no text to copy", async () => {
    const { editing } = setup({
      answer: (b) => json({ cursor: "c", results: b.mutations.map((m) => ({ id: m.id, status: "rejected", error: "deleted" })) }),
    });
    editing.edits.setNotes("t1", "");
    await editing.outbox.flush();
    expect(editing.notices.list()).toHaveLength(1);
    expect(editing.notices.list()[0]).not.toHaveProperty("recoverText");
  });

  it("a refused rename has no text to copy", async () => {
    const { editing } = setup({
      answer: (b) => json({ cursor: "c", results: b.mutations.map((m) => ({ id: m.id, status: "rejected", error: "deleted" })) }),
    });
    editing.edits.rename("t1", "A");
    await editing.outbox.flush();
    expect(editing.notices.list()[0]).not.toHaveProperty("recoverText");
  });
});

describe("flushWithin (sign-out)", () => {
  const edit: Mutation = { id: "m1", at: "2026-11-27T12:00:00.000Z", op: "task.update", sid: "t1", fields: { title: "A" } };
  function fakeTimers() {
    const timers: { fn: () => void; ms: number }[] = [];
    return { timers, schedule: (fn: () => void, ms: number) => (timers.push({ fn, ms }), () => {}) };
  }

  it("resolves when the flush finishes", async () => {
    const t = fakeTimers();
    let done = false;
    await flushWithin({ unsent: () => [edit], flush: async () => void (done = true) }, 3000, t.schedule);
    expect(done).toBe(true);
  });

  it("gives up after 3 s when the flush hangs", async () => {
    const t = fakeTimers();
    let resolved = false;
    const p = flushWithin({ unsent: () => [edit], flush: () => new Promise<void>(() => {}) }, 3000, t.schedule).then(() => (resolved = true));
    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(t.timers.map((x) => x.ms)).toEqual([3000]);
    t.timers[0]!.fn();
    await p;
    expect(resolved).toBe(true);
  });

  it("resolves at once with nothing unsent, without waiting on a pull retry", async () => {
    const t = fakeTimers();
    let flushed = false;
    await flushWithin({ unsent: () => [], flush: () => ((flushed = true), new Promise<void>(() => {})) }, 3000, t.schedule);
    expect(flushed).toBe(false);
    expect(t.timers).toEqual([]);
  });

  it("resolves when the flush throws", async () => {
    const t = fakeTimers();
    await expect(flushWithin({ unsent: () => [edit], flush: async () => Promise.reject(new Error("x")) }, 3000, t.schedule)).resolves.toBeUndefined();
  });

  it("a sign-out after it counts only what is still unsent", async () => {
    const { editing, session } = setup();
    editing.edits.rename("t1", "A");
    await flushWithin(editing.outbox, 3000, () => () => {});
    session.end("signed_out");
    expect(editing.discarded()).toBe(0);
  });
});

describe("watchOnline", () => {
  it("flushes the outbox when the browser comes back online, until stopped", () => {
    const target = new EventTarget();
    const flush = vi.fn(async () => {});
    const stop = watchOnline({ flush }, target);
    target.dispatchEvent(new Event("online"));
    expect(flush).toHaveBeenCalledTimes(1);
    stop();
    target.dispatchEvent(new Event("online"));
    expect(flush).toHaveBeenCalledTimes(1);
  });
});

describe("createEditing: page notices", () => {
  it("add shows a notice the page raised itself", () => {
    const { editing } = setup();
    editing.notices.add({ op: "task.create", sid: "", error: "no_default_list" });
    expect(editing.notices.list()).toEqual([{ id: expect.any(Number), op: "task.create", sid: "", error: "no_default_list" }]);
  });
});

describe("warnOnLeave", () => {
  const calm = { editorDirty: false, unsentUploads: 0, unsentEdits: 0, unsavedEdits: 0, storageKeepsEdits: true, leavingOnPurpose: false };

  it("stays quiet when nothing would be lost", () => {
    expect(warnOnLeave(calm)).toBe(false);
    // Stored edits send on the next start.
    expect(warnOnLeave({ ...calm, unsentEdits: 3 })).toBe(false);
  });

  it("warns for an edit box with a change, an unsent upload, or an edit storage doesn't hold", () => {
    expect(warnOnLeave({ ...calm, editorDirty: true })).toBe(true);
    expect(warnOnLeave({ ...calm, unsentUploads: 1 })).toBe(true);
    expect(warnOnLeave({ ...calm, unsentEdits: 2, unsavedEdits: 1 })).toBe(true);
  });

  it("counts every unsent edit when the page has no storage", () => {
    expect(warnOnLeave({ ...calm, unsentEdits: 1, storageKeepsEdits: false })).toBe(true);
  });

  it("stays quiet when the page reloads itself", () => {
    expect(warnOnLeave({ ...calm, editorDirty: true, unsentUploads: 1, leavingOnPurpose: true })).toBe(false);
  });
});

describe("createEditing: unsaved", () => {
  it("counts edits whose storage write failed", async () => {
    const syncStorage = memorySyncStorage();
    const failing: SyncStorage = { ...syncStorage, commit: () => Promise.reject(new Error("quota")) };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { editing } = setup({ syncStorage: failing, answer: () => new Promise<Response>(() => {}) });
    editing.edits.rename("t1", "New");
    await new Promise((r) => setTimeout(r, 0));
    expect(editing.unsaved()).toBe(1);
    vi.restoreAllMocks();
  });
});

describe("reloading for an update", () => {
  const calm = { editorDirty: false, unsentUploads: 0, unsentEdits: 0, unsavedEdits: 0, storageKeepsEdits: true, leavingOnPurpose: false };
  it("may skip the leave prompt when nothing is unsaved, unsent edits being kept in storage", () => {
    expect(mayReloadSilently(calm)).toBe(true);
    expect(mayReloadSilently({ ...calm, unsentEdits: 3 })).toBe(true);
  });
  it("leaves the prompt to the browser when an edit box, an upload or an unwritten edit would be lost", () => {
    expect(mayReloadSilently({ ...calm, editorDirty: true })).toBe(false);
    expect(mayReloadSilently({ ...calm, unsentUploads: 1 })).toBe(false);
    expect(mayReloadSilently({ ...calm, unsentEdits: 2, unsavedEdits: 1 })).toBe(false);
  });
  it("ignores leavingOnPurpose: the reload isn't on purpose until this says so", () => {
    expect(mayReloadSilently({ ...calm, editorDirty: true, leavingOnPurpose: true })).toBe(false);
  });
});
