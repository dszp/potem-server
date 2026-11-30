import { describe, expect, it, vi } from "vitest";
import type { Mutation, MutationResult, SendResult } from "./mutation";
import { type OutboxDeps, createOutbox } from "./outbox";
import { type Commit, type SyncStorage, memoryStorage } from "./storage";

class SignedOut extends Error {}
class Permanent extends Error {}

// A virtual clock behind the injected schedule: timers fire only when tick()
// passes their due time, so every delay the outbox asks for is observable.
function fakeClock() {
  let now = 0;
  let timers: { at: number; fn: () => void; live: boolean }[] = [];
  return {
    schedule(fn: () => void, ms: number) {
      const t = { at: now + ms, fn, live: true };
      timers.push(t);
      return () => {
        t.live = false;
      };
    },
    now: () => now,
    // Delays of the timers still waiting, relative to now.
    waiting: () => timers.filter((t) => t.live).map((t) => t.at - now),
    async tick(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        now = due.at;
        due.live = false;
        timers = timers.filter((t) => t.live);
        due.fn();
        await settle();
      }
      now = end;
      await settle();
    },
  };
}

const settle = () => new Promise<void>((r) => setTimeout(r, 0));

type Responder = (batch: Mutation[]) => SendResult | Error;

function harness(respond: Responder = (b) => answer(b, "applied"), more: Partial<OutboxDeps> = {}) {
  const clock = fakeClock();
  const sent: string[][] = [];
  const sentBytes: number[] = [];
  let pulls = 0;
  let n = 0;
  let responder = respond;
  let pullFails: () => Error | null = () => null;
  const deps: OutboxDeps = {
    async send(batch) {
      sent.push(batch.map((m) => m.id));
      sentBytes.push(JSON.stringify(batch).length);
      const r = responder(batch);
      if (r instanceof Error) throw r;
      return r;
    },
    async pull() {
      pulls += 1;
      const e = pullFails();
      if (e) throw e;
    },
    // The device clock follows the virtual one.
    now: () => new Date(Date.UTC(2026, 10, 27, 12, 0, 0) + clock.now()),
    random: () => `m-${++n}`,
    schedule: clock.schedule,
    isSignedOut: (e) => e instanceof SignedOut,
    isPermanent: (e) => e instanceof Permanent,
    storage: memoryStorage(),
    ...more,
  };
  const outbox = createOutbox(deps);
  return {
    outbox,
    clock,
    sent,
    sentBytes,
    pulls: () => pulls,
    respondWith(r: Responder) {
      responder = r;
    },
    pullWith(f: () => Error | null) {
      pullFails = f;
    },
  };
}

function answer(batch: Mutation[], status: "applied" | "duplicate" | "skipped"): SendResult {
  return { cursor: "c1", results: batch.map((m) => ({ id: m.id, status, sid: m.sid }) as MutationResult) };
}

const edit = (sid: string) => ({ op: "task.update" as const, sid, fields: { title: sid } });

// A memory storage that records every commit it is given.
function recording() {
  const inner = memoryStorage();
  const commits: Commit[] = [];
  const storage: Pick<SyncStorage, "commit"> = {
    commit(c) {
      commits.push(c);
      return inner.commit(c);
    },
  };
  return { inner, commits, storage };
}

// The stored outbox as [id, state] pairs, after pending writes have run.
async function stored(s: SyncStorage): Promise<[string, string][]> {
  await settle();
  return (await s.load()).outbox.map((m) => [m.mutation.id, m.state]);
}

describe("outbox", () => {
  it("stores an edit with an id and the device time", () => {
    const { outbox } = harness();
    const m = outbox.enqueue(edit("t1"));
    expect(m).toEqual({ id: "m-1", at: "2026-11-27T12:00:00.000Z", op: "task.update", sid: "t1", fields: { title: "t1" } });
    expect(outbox.pending()).toEqual([m]);
  });

  it("sends 300 ms after the first edit, with every edit from that window in one batch", async () => {
    const h = harness();
    h.outbox.enqueue(edit("t1"));
    await h.clock.tick(200);
    h.outbox.enqueue(edit("t2"));
    await h.clock.tick(99);
    expect(h.sent).toEqual([]);
    await h.clock.tick(1);
    expect(h.sent).toEqual([["m-1", "m-2"]]);
    expect(h.outbox.pending()).toEqual([]);
  });

  it("batches at 25, in queue order", async () => {
    const h = harness();
    for (let i = 1; i <= 60; i++) h.outbox.enqueue(edit(`t${i}`));
    await h.outbox.flush();
    expect(h.sent.map((b) => b.length)).toEqual([25, 25, 10]);
    expect(h.sent.flat()).toEqual(Array.from({ length: 60 }, (_, i) => `m-${i + 1}`));
    expect(h.outbox.pending()).toEqual([]);
    expect(h.pulls()).toBe(3);
  });

  it("never has two requests in flight; a flush during a send joins it", async () => {
    const clock = fakeClock();
    let open = 0;
    let most = 0;
    const releases: (() => void)[] = [];
    let n = 0;
    const outbox = createOutbox({
      send(batch) {
        open += 1;
        most = Math.max(most, open);
        return new Promise<SendResult>((resolve) => {
          releases.push(() => {
            open -= 1;
            resolve(answer(batch, "applied"));
          });
        });
      },
      pull: async () => {},
      now: () => new Date(0),
      random: () => `m-${++n}`,
      schedule: clock.schedule,
      isSignedOut: () => false,
      isPermanent: () => false,
      storage: memoryStorage(),
    });
    outbox.enqueue(edit("t1"));
    const first = outbox.flush();
    await settle();
    outbox.enqueue(edit("t2")); // waits for the next batch
    const second = outbox.flush();
    await clock.tick(300); // the debounce timer fires while the send is open
    expect(releases).toHaveLength(1);
    releases[0]!();
    await settle();
    expect(releases).toHaveLength(2); // t2 goes next, in its own batch
    releases[1]!();
    await Promise.all([first, second]);
    expect(most).toBe(1);
    expect(outbox.pending()).toEqual([]);
  });

  it("keeps edits to one task in order across batches", async () => {
    const h = harness();
    h.outbox.enqueue({ op: "task.update", sid: "t1", fields: { status: "completed" } });
    h.outbox.enqueue({ op: "task.update", sid: "t1", fields: { status: "notStarted" } });
    await h.outbox.flush();
    expect(h.sent).toEqual([["m-1", "m-2"]]);
  });

  it("drops applied and duplicate, rejects rejected and failed retry:false, keeps failed retry:true and skipped", async () => {
    const h = harness((b) => ({
      cursor: "c2",
      results: [
        { id: b[0]!.id, status: "applied", sid: "t1" },
        { id: b[1]!.id, status: "duplicate", sid: "t2" },
        { id: b[2]!.id, status: "rejected", error: "deleted" },
        { id: b[3]!.id, status: "failed", error: "bad_thing", retry: false },
        { id: b[4]!.id, status: "failed", error: "graph_unavailable", retry: true },
        { id: b[5]!.id, status: "skipped" },
      ],
    }));
    const rejected: [string, unknown][] = [];
    h.outbox.onRejected((m, e) => rejected.push([m.sid, e]));
    for (const s of ["t1", "t2", "t3", "t4", "t5", "t6"]) h.outbox.enqueue(edit(s));
    await h.outbox.flush();
    expect(h.outbox.pending().map((m) => m.sid)).toEqual(["t5", "t6"]);
    expect(rejected).toEqual([
      ["t3", { error: "deleted" }],
      ["t4", { error: "bad_thing", retry: false }],
    ]);
  });

  it("keeps a sent mutation the results leave out, and ignores results for ids it never sent", async () => {
    const h = harness(() => ({
      cursor: "c2",
      results: [
        { id: "m-1", status: "applied", sid: "t1" },
        { id: "m-unknown", status: "rejected", error: "deleted" },
      ],
    }));
    const rejected: unknown[] = [];
    h.outbox.onRejected((m) => rejected.push(m));
    h.outbox.enqueue(edit("t1"));
    h.outbox.enqueue(edit("t2"));
    await h.outbox.flush();
    // m-1 went through, so m-2 is resent at once; that answer removes nothing,
    // so the outbox backs off.
    expect(h.sent).toEqual([["m-1", "m-2"], ["m-2"]]);
    expect(h.outbox.pending().map((m) => m.sid)).toEqual(["t2"]);
    expect(h.clock.waiting()).toEqual([1000]);
    expect(rejected).toEqual([]);
  });

  it("retries keep ids: a thrown send is retried with the same mutations", async () => {
    const h = harness(() => new Error("network"));
    h.outbox.enqueue({ op: "task.create", sid: "t1", fields: { list_id: "l1", title: "Example" } });
    await h.outbox.flush();
    expect(h.outbox.pending()).toHaveLength(1);
    h.respondWith((b) => answer(b, "duplicate"));
    await h.clock.tick(1000);
    expect(h.sent).toEqual([["m-1"], ["m-1"]]);
    expect(h.outbox.pending()).toEqual([]);
  });

  it("backs off 1 s, 2 s, 4 s … capped at 30 s, and resets after a batch goes through", async () => {
    const h = harness(() => new Error("503"));
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      const [wait] = h.clock.waiting();
      delays.push(wait!);
      await h.clock.tick(wait!);
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    expect(h.sent).toHaveLength(8);
    expect(new Set(h.sent.flat())).toEqual(new Set(["m-1"]));

    h.respondWith((b) => answer(b, "applied"));
    await h.clock.tick(30000);
    expect(h.outbox.pending()).toEqual([]);

    h.respondWith(() => new Error("503"));
    h.outbox.enqueue(edit("t2"));
    await h.outbox.flush();
    expect(h.clock.waiting()).toEqual([1000]);
  });

  it("a new edit during a backoff gets the normal 300 ms window, resending the head with it", async () => {
    const h = harness(() => new Error("network"));
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    for (let i = 0; i < 4; i++) await h.clock.tick(h.clock.waiting()[0]!);
    expect(h.clock.waiting()).toEqual([16000]);
    h.respondWith((b) => answer(b, "applied"));
    h.outbox.enqueue(edit("t2"));
    expect(h.clock.waiting()).toEqual([300]);
    await h.clock.tick(300);
    expect(h.sent.at(-1)).toEqual(["m-1", "m-2"]);
    expect(h.outbox.pending()).toEqual([]);
  });

  it("a new edit during a backoff that fails again backs off longer, not from the start", async () => {
    const h = harness(() => new Error("network"));
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    await h.clock.tick(1000); // second failure: 2 s
    h.outbox.enqueue(edit("t2"));
    await h.clock.tick(300);
    expect(h.clock.waiting()).toEqual([4000]);
  });

  it("gives up on a mutation answered failed with retry the sixth time: onRejected with its last error", async () => {
    let call = 0;
    const h = harness((b) => ({
      cursor: "c",
      results: b.map((m) => ({ id: m.id, status: "failed" as const, error: `graph_unavailable_${++call}`, retry: true })),
    }));
    const rejected: [string, unknown][] = [];
    h.outbox.onRejected((m, e) => rejected.push([m.id, e]));
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    for (let i = 0; i < 4; i++) await h.clock.tick(h.clock.waiting()[0]!);
    expect(h.sent).toHaveLength(5);
    expect(rejected).toEqual([]);
    await h.clock.tick(h.clock.waiting()[0]!);
    expect(h.sent).toHaveLength(6);
    expect(rejected).toEqual([["m-1", { error: "graph_unavailable_6" }]]);
    expect(h.outbox.pending()).toEqual([]);
    expect(h.clock.waiting()).toEqual([]);
  });

  it("gives up on a mutation still answered failed with retry more than 5 minutes after its first failure", async () => {
    let failNext = true;
    const h = harness((b) =>
      failNext
        ? { cursor: "c", results: b.map((m) => ({ id: m.id, status: "failed" as const, error: "graph_unavailable", retry: true })) }
        : new Error("network"),
    );
    const rejected: [string, unknown][] = [];
    h.outbox.onRejected((m, e) => rejected.push([m.id, e]));
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    // Thrown sends don't count as failed answers; only time passes.
    failNext = false;
    while (h.clock.now() < 5 * 60_000) await h.clock.tick(h.clock.waiting()[0]!);
    expect(rejected).toEqual([]);
    failNext = true;
    await h.clock.tick(h.clock.waiting()[0]!);
    expect(rejected).toEqual([["m-1", { error: "graph_unavailable" }]]);
    expect(h.outbox.pending()).toEqual([]);
  });

  it("a duplicate carrying a stored rejected result is rejected with the stored error", async () => {
    const h = harness((b) => ({
      cursor: "c",
      results: [{ id: b[0]!.id, status: "duplicate", result: { id: b[0]!.id, status: "rejected", error: "deleted" } }],
    }));
    const rejected: [string, unknown][] = [];
    h.outbox.onRejected((m, e) => rejected.push([m.id, e]));
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    expect(rejected).toEqual([["m-1", { error: "deleted" }]]);
    expect(h.outbox.pending()).toEqual([]);
  });

  it("reports superseded_fields of an applied result, or of a duplicate's stored applied result", async () => {
    const h = harness((b) => ({
      cursor: "c",
      results: [
        { id: b[0]!.id, status: "applied", sid: "t1", superseded_fields: ["title"] },
        { id: b[1]!.id, status: "duplicate", result: { id: b[1]!.id, status: "applied", sid: "t2", superseded_fields: ["due", "importance"] } },
        { id: b[2]!.id, status: "applied", sid: "t3", superseded_fields: [] },
        { id: b[3]!.id, status: "duplicate" },
      ],
    }));
    const superseded: [string, string[]][] = [];
    const rejected: unknown[] = [];
    h.outbox.onSuperseded((m, fields) => superseded.push([m.id, fields]));
    h.outbox.onRejected((m) => rejected.push(m));
    for (const s of ["t1", "t2", "t3", "t4"]) h.outbox.enqueue(edit(s));
    await h.outbox.flush();
    expect(superseded).toEqual([
      ["m-1", ["title"]],
      ["m-2", ["due", "importance"]],
    ]);
    expect(rejected).toEqual([]);
    expect(h.outbox.pending()).toEqual([]);
  });

  it("skipped retried: kept, backed off, and sent again in order", async () => {
    const h = harness((b) => ({
      cursor: "c2",
      results: [
        { id: b[0]!.id, status: "failed", error: "graph_unavailable", retry: true },
        { id: b[1]!.id, status: "skipped" },
      ],
    }));
    h.outbox.enqueue({ op: "task.create", sid: "t1", fields: { list_id: "l1", title: "Example" } });
    h.outbox.enqueue({ op: "task.update", sid: "t1", fields: { importance: "high" } });
    await h.outbox.flush();
    expect(h.outbox.pending().map((m) => m.id)).toEqual(["m-1", "m-2"]);
    expect(h.clock.waiting()).toEqual([1000]);
    h.respondWith((b) => answer(b, "applied"));
    await h.clock.tick(1000);
    expect(h.sent).toEqual([["m-1", "m-2"], ["m-1", "m-2"]]);
    expect(h.outbox.pending()).toEqual([]);
  });

  it("pulls after each answered batch, before the sent edits leave pending()", async () => {
    const seen: number[] = [];
    let pending = 0;
    const clock = fakeClock();
    let n = 0;
    const outbox = createOutbox({
      send: async (b) => answer(b, "applied"),
      pull: async () => {
        seen.push(pending);
      },
      now: () => new Date(0),
      random: () => `m-${++n}`,
      schedule: clock.schedule,
      isSignedOut: () => false,
      isPermanent: () => false,
      storage: memoryStorage(),
    });
    outbox.subscribe(() => {
      pending = outbox.pending().length;
    });
    for (let i = 0; i < 30; i++) outbox.enqueue(edit(`t${i}`));
    await outbox.flush();
    // Two batches, two pulls; each pull ran while that batch was still pending,
    // so the overlay never drops an edit before the mirror has it.
    expect(seen).toEqual([30, 5]);
  });

  it("does not pull after a thrown send", async () => {
    const h = harness(() => new Error("network"));
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    expect(h.pulls()).toBe(0);
  });

  it("when the pull after an answer fails, keeps the applied edits in pending() and retries the pull after 2 s, then backs off", async () => {
    const h = harness();
    let failing = true;
    h.pullWith(() => (failing ? new Error("pull failed") : null));
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    // Sent and applied, but the mirror hasn't caught up: the overlay keeps it.
    expect(h.sent).toEqual([["m-1"]]);
    expect(h.outbox.pending().map((m) => m.id)).toEqual(["m-1"]);
    expect(h.outbox.unsent()).toEqual([]);
    expect(h.clock.waiting()).toEqual([2000]);
    await h.clock.tick(2000);
    expect(h.pulls()).toBe(2);
    expect(h.clock.waiting()).toEqual([4000]);
    failing = false;
    await h.clock.tick(4000);
    expect(h.pulls()).toBe(3);
    expect(h.outbox.pending()).toEqual([]);
    expect(h.clock.waiting()).toEqual([]);
    expect(h.sent).toEqual([["m-1"]]); // never resent
  });

  it("a rejected result leaves pending() even when the pull fails", async () => {
    const h = harness((b) => ({ cursor: "c", results: [{ id: b[0]!.id, status: "rejected", error: "deleted" }] }));
    h.pullWith(() => new Error("pull failed"));
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    expect(h.outbox.pending()).toEqual([]);
  });

  it("a later batch's successful pull also clears edits an earlier failed pull left behind", async () => {
    const h = harness();
    let failing = true;
    h.pullWith(() => (failing ? new Error("pull failed") : null));
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    failing = false;
    h.outbox.enqueue(edit("t2"));
    expect(h.outbox.pending().map((m) => m.id)).toEqual(["m-1", "m-2"]);
    await h.outbox.flush();
    expect(h.outbox.pending()).toEqual([]);
    expect(h.clock.waiting()).toEqual([]);
  });

  it("discard counts only unsent edits, and drops the ones awaiting a pull", async () => {
    const h = harness();
    h.pullWith(() => new Error("pull failed"));
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    h.respondWith(() => new Error("network"));
    h.outbox.enqueue(edit("t2"));
    await h.outbox.flush();
    expect(h.outbox.pending().map((m) => m.id)).toEqual(["m-1", "m-2"]);
    expect(h.outbox.discard()).toBe(1);
    expect(h.outbox.pending()).toEqual([]);
    expect(h.clock.waiting()).toEqual([]);
  });

  it("flush with nothing unsent retries a failed pull at once", async () => {
    const h = harness();
    let failing = true;
    h.pullWith(() => (failing ? new Error("pull failed") : null));
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    failing = false;
    await h.outbox.flush();
    expect(h.pulls()).toBe(2);
    expect(h.outbox.pending()).toEqual([]);
    expect(h.clock.waiting()).toEqual([]);
  });

  it("keeps sending when pull throws", async () => {
    const clock = fakeClock();
    let n = 0;
    const sent: number[] = [];
    const outbox = createOutbox({
      send: async (b) => {
        sent.push(b.length);
        return answer(b, "applied");
      },
      pull: async () => {
        throw new Error("pull failed");
      },
      now: () => new Date(0),
      random: () => `m-${++n}`,
      schedule: clock.schedule,
      isSignedOut: () => false,
      isPermanent: () => false,
      storage: memoryStorage(),
    });
    for (let i = 0; i < 26; i++) outbox.enqueue(edit(`t${i}`));
    await outbox.flush();
    expect(sent).toEqual([25, 1]);
    expect(outbox.unsent()).toEqual([]);
    expect(outbox.pending()).toHaveLength(26);
  });

  it("subscribe fires on enqueue, removal and discard", async () => {
    const h = harness();
    let calls = 0;
    const off = h.outbox.subscribe(() => calls++);
    h.outbox.enqueue(edit("t1"));
    expect(calls).toBe(1);
    await h.outbox.flush();
    // Once as the answer takes it out of unsent(), once as the pull takes it
    // out of pending().
    expect(calls).toBe(3);
    h.outbox.enqueue(edit("t2"));
    h.outbox.discard();
    expect(calls).toBe(5);
    off();
    h.outbox.enqueue(edit("t3"));
    expect(calls).toBe(5);
  });

  it("discard returns the count and cancels the timer", async () => {
    const h = harness();
    h.outbox.enqueue(edit("t1"));
    h.outbox.enqueue(edit("t2"));
    expect(h.outbox.discard()).toBe(2);
    expect(h.outbox.pending()).toEqual([]);
    expect(h.clock.waiting()).toEqual([]);
    await h.clock.tick(60000);
    expect(h.sent).toEqual([]);
  });

  it("discard cancels a backoff", async () => {
    const h = harness(() => new Error("network"));
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    expect(h.outbox.discard()).toBe(1);
    expect(h.clock.waiting()).toEqual([]);
  });

  it("sends nothing after SignedOutError", async () => {
    const h = harness(() => new SignedOut());
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    expect(h.clock.waiting()).toEqual([]);
    h.respondWith((b) => answer(b, "applied"));
    h.outbox.enqueue(edit("t2"));
    await h.outbox.flush();
    await h.clock.tick(60000);
    expect(h.sent).toEqual([["m-1"]]);
    expect(h.pulls()).toBe(0);
    // The edits stay until sign-out discards them, so the count can be shown.
    expect(h.outbox.discard()).toBe(2);
  });

  it("sends an edit enqueued while a run is shutting down", async () => {
    const h = harness();
    let once = true;
    h.outbox.subscribe(() => {
      // Two microtasks after the pull empties pending(): the run's loop has
      // returned but the run itself hasn't been cleared yet. (Checked: with
      // the re-arm in flush's finally removed, this test fails.)
      if (once && h.outbox.pending().length === 0) {
        once = false;
        void Promise.resolve().then(() => undefined).then(() => h.outbox.enqueue(edit("t2")));
      }
    });
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    await settle();
    expect(h.outbox.pending().map((m) => m.id)).toEqual(["m-2"]);
    await h.clock.tick(300);
    expect(h.sent).toEqual([["m-1"], ["m-2"]]);
    expect(h.outbox.pending()).toEqual([]);
  });

  it("caps a batch at 192 KiB of JSON as well as 25 mutations", async () => {
    const h = harness();
    const text = "x".repeat(30 * 1024);
    for (let i = 1; i <= 10; i++) h.outbox.enqueue({ op: "task.update", sid: `t${i}`, fields: { title: text } });
    await h.outbox.flush();
    expect(h.sent.length).toBeGreaterThan(1);
    for (const bytes of h.sentBytes) expect(bytes).toBeLessThanOrEqual(192 * 1024);
    expect(h.sent.flat()).toEqual(Array.from({ length: 10 }, (_, i) => `m-${i + 1}`));
    expect(h.outbox.pending()).toEqual([]);
  });

  it("rejects a mutation larger than a batch as too_large and sends the rest", async () => {
    const h = harness();
    const rejected: [string, unknown][] = [];
    h.outbox.onRejected((m, e) => rejected.push([m.id, e]));
    h.outbox.enqueue(edit("t1"));
    h.outbox.enqueue({ op: "task.update", sid: "t2", fields: { title: "x".repeat(200 * 1024) } });
    h.outbox.enqueue(edit("t3"));
    await h.outbox.flush();
    expect(h.sent).toEqual([["m-1"], ["m-3"]]);
    expect(rejected).toEqual([["m-2", { error: "too_large" }]]);
    expect(h.outbox.pending()).toEqual([]);
  });

  it("splits a permanently refused batch until the one bad edit is found, in order, never resending a batch", async () => {
    const h = harness((b) => (b.some((m) => m.sid === "t3") ? new Permanent("400") : answer(b, "applied")));
    const rejected: [string, unknown][] = [];
    h.outbox.onRejected((m, e) => rejected.push([m.id, e]));
    for (const s of ["t1", "t2", "t3", "t4"]) h.outbox.enqueue(edit(s));
    await h.outbox.flush();
    expect(h.sent).toEqual([["m-1", "m-2", "m-3", "m-4"], ["m-1", "m-2"], ["m-3", "m-4"], ["m-3"], ["m-4"]]);
    expect(rejected).toEqual([["m-3", { error: "refused" }]]);
    expect(h.outbox.pending()).toEqual([]);
    expect(h.clock.waiting()).toEqual([]);
    expect(new Set(h.sent.map((b) => b.join())).size).toBe(h.sent.length);
  });

  it("a batch that made progress without a failure resets the backoff and sends the rest at once", async () => {
    let call = 0;
    const h = harness((b) => {
      call += 1;
      if (call === 1) return new Error("network");
      if (call === 2) return { cursor: "c", results: [{ id: b[0]!.id, status: "applied" }, { id: b[1]!.id, status: "skipped" }] };
      return answer(b, "applied");
    });
    h.outbox.enqueue(edit("t1"));
    h.outbox.enqueue(edit("t2"));
    await h.outbox.flush();
    expect(h.clock.waiting()).toEqual([1000]);
    await h.clock.tick(1000);
    expect(h.sent).toEqual([["m-1", "m-2"], ["m-1", "m-2"], ["m-2"]]);
    expect(h.outbox.pending()).toEqual([]);
    expect(h.clock.waiting()).toEqual([]);
    h.respondWith(() => new Error("network"));
    h.outbox.enqueue(edit("t3"));
    await h.outbox.flush();
    expect(h.clock.waiting()).toEqual([1000]);
  });

  it("a discard while a request is open: no onRejected for discarded edits, no timer left behind", async () => {
    const clock = fakeClock();
    let release: (r: SendResult) => void = () => {};
    let n = 0;
    const outbox = createOutbox({
      send: () => new Promise<SendResult>((r) => (release = r)),
      pull: async () => {},
      now: () => new Date(0),
      random: () => `m-${++n}`,
      schedule: clock.schedule,
      isSignedOut: () => false,
      isPermanent: () => false,
      storage: memoryStorage(),
    });
    const rejected: unknown[] = [];
    outbox.onRejected((m) => rejected.push(m));
    outbox.enqueue(edit("t1"));
    outbox.enqueue(edit("t2"));
    const done = outbox.flush();
    await settle();
    expect(outbox.discard()).toBe(2);
    release({
      cursor: "c",
      results: [
        { id: "m-1", status: "rejected", error: "deleted" },
        { id: "m-2", status: "failed", error: "graph_unavailable", retry: true },
      ],
    });
    await done;
    expect(rejected).toEqual([]);
    expect(clock.waiting()).toEqual([]);
    expect(outbox.pending()).toEqual([]);
  });
});

describe("outbox halt", () => {
  it("halt stops the outbox and writes nothing", async () => {
    const r = recording();
    const h = harness(undefined, { storage: r.storage });
    h.outbox.enqueue(edit("t1"));
    h.outbox.enqueue(edit("t2"));
    await settle();
    const commitsBefore = r.commits.length;
    const notified = vi.fn();
    h.outbox.subscribe(notified);
    expect(h.outbox.halt()).toBe(2);
    expect(h.outbox.pending()).toEqual([]);
    expect(h.outbox.unsent()).toEqual([]);
    expect(notified).toHaveBeenCalled();
    await h.clock.tick(120_000);
    await h.outbox.flush();
    expect(h.sent).toEqual([]);
    expect(r.commits).toHaveLength(commitsBefore);
    expect((await r.inner.load()).outbox).toHaveLength(2);
  });
});

describe("outbox stored()", () => {
  it("resolves once every write issued before it, halted ones included, has reached storage", async () => {
    const inner = memoryStorage();
    const gates: Array<() => void> = [];
    // Each commit waits until the test lets it go, as a slow database would.
    const storage: Pick<SyncStorage, "commit"> = {
      commit: (c) => new Promise<void>((resolve) => gates.push(() => void inner.commit(c).then(resolve))),
    };
    const h = harness(undefined, { storage });
    h.outbox.enqueue(edit("t1"));
    h.outbox.enqueue(edit("t2"));
    h.outbox.halt();
    let done = false;
    const all = h.outbox.stored().then(() => (done = true));
    await settle();
    expect(done).toBe(false);
    gates.shift()!();
    await settle();
    expect(done).toBe(false);
    gates.shift()!();
    await all;
    expect((await inner.load()).outbox.map((m) => m.mutation.id)).toEqual(["m-1", "m-2"]);
  });

  it("an edit enqueued after halt is in storage once stored() resolves", async () => {
    const r = recording();
    const h = harness(undefined, { storage: r.storage });
    h.outbox.halt();
    h.outbox.enqueue(edit("t1"));
    await h.outbox.stored();
    expect((await r.inner.load()).outbox.map((m) => [m.mutation.id, m.state])).toEqual([["m-1", "unsent"]]);
  });
});

describe("outbox storage", () => {
  it("enqueue writes the mutation as unsent with its id and at", async () => {
    const r = recording();
    const h = harness(undefined, { storage: r.storage });
    const m = h.outbox.enqueue(edit("t1"));
    await settle();
    expect(r.commits).toEqual([{ putMutations: [{ mutation: m, state: "unsent" }] }]);
    expect((await r.inner.load()).outbox).toEqual([
      { mutation: { id: "m-1", at: "2026-11-27T12:00:00.000Z", op: "task.update", sid: "t1", fields: { title: "t1" } }, state: "unsent" },
    ]);
  });

  it("an applied answer writes it as applied, and the pull that lands drops it", async () => {
    const r = recording();
    const h = harness(undefined, { storage: r.storage });
    let failing = true;
    h.pullWith(() => (failing ? new Error("pull failed") : null));
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    expect(await stored(r.inner)).toEqual([["m-1", "applied"]]);
    failing = false;
    await h.outbox.flush();
    expect(await stored(r.inner)).toEqual([]);
    expect(r.commits.slice(1)).toEqual([
      { putMutations: [{ mutation: expect.objectContaining({ id: "m-1" }), state: "applied" }] },
      { dropMutations: ["m-1"] },
    ]);
  });

  // The commits that name mutation `id`, in order, once the writes still on the chain have run.
  const commitsFor = async (commits: Commit[], id: string) => {
    await settle();
    return commits.filter((c) => c.putMutations?.some((p) => p.mutation.id === id) || c.dropMutations?.includes(id));
  };
  const storedThenDropped = (id: string) => [
    { putMutations: [{ mutation: expect.objectContaining({ id }), state: "unsent" }] },
    { dropMutations: [id] },
  ];

  it("a rejected mutation is dropped from storage", async () => {
    const r = recording();
    const h = harness((b) => ({ cursor: "c", results: b.map((m) => ({ id: m.id, status: "rejected" as const, error: "deleted" })) }), {
      storage: r.storage,
    });
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    expect(await commitsFor(r.commits, "m-1"), "rejected").toEqual(storedThenDropped("m-1"));
  });

  it("a mutation answered failed with retry: false is dropped from storage", async () => {
    const r = recording();
    const h = harness(
      (b) => ({ cursor: "c", results: b.map((m) => ({ id: m.id, status: "failed" as const, error: "bad_thing", retry: false })) }),
      { storage: r.storage },
    );
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    expect(await commitsFor(r.commits, "m-1"), "failed retry: false").toEqual(storedThenDropped("m-1"));
  });

  it("a too_large mutation is dropped from storage", async () => {
    const r = recording();
    const h = harness(undefined, { storage: r.storage });
    h.outbox.enqueue({ op: "task.update", sid: "t1", fields: { title: "x".repeat(200 * 1024) } });
    await h.outbox.flush();
    expect(h.sent).toEqual([]);
    expect(await commitsFor(r.commits, "m-1"), "too_large").toEqual(storedThenDropped("m-1"));
  });

  it("a refused mutation, bisected out of its batch, is dropped from storage", async () => {
    const r = recording();
    const h = harness((b) => (b.some((m) => m.sid === "t2") ? new Permanent("400") : answer(b, "applied")), { storage: r.storage });
    h.outbox.enqueue(edit("t1"));
    h.outbox.enqueue(edit("t2"));
    await h.outbox.flush();
    expect(h.sent).toEqual([["m-1", "m-2"], ["m-1"], ["m-2"]]);
    expect(await commitsFor(r.commits, "m-2"), "refused").toEqual(storedThenDropped("m-2"));
  });

  it("a mutation given up after repeated failed answers is dropped from storage", async () => {
    const r = recording();
    const h = harness(
      (b) => ({ cursor: "c", results: b.map((m) => ({ id: m.id, status: "failed" as const, error: "graph_unavailable", retry: true })) }),
      { storage: r.storage },
    );
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    for (let i = 0; i < 5; i++) await h.clock.tick(h.clock.waiting()[0]!);
    expect(h.sent).toHaveLength(6);
    expect(await commitsFor(r.commits, "m-1"), "given up").toEqual(storedThenDropped("m-1"));
  });

  it("a signed-out send stops with no storage write after it", async () => {
    const r = recording();
    const h = harness(() => new SignedOut(), { storage: r.storage });
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    await h.clock.tick(60_000);
    await settle();
    expect(r.commits).toEqual(storedThenDropped("m-1").slice(0, 1));
    expect(await stored(r.inner)).toEqual([["m-1", "unsent"]]);
  });

  it("discard drops every queued and applied mutation from storage", async () => {
    const r = recording();
    const h = harness(undefined, { storage: r.storage });
    h.pullWith(() => new Error("pull failed"));
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush(); // m-1 applied, waiting for a pull
    h.respondWith(() => new Error("network"));
    h.outbox.enqueue(edit("t2"));
    await h.outbox.flush(); // m-2 unsent, backing off
    h.outbox.enqueue(edit("t3")); // m-3 discarded in the tick it was made
    expect(h.outbox.discard()).toBe(2);
    expect(await stored(r.inner)).toEqual([]);
    expect(r.commits.at(-1)?.dropMutations?.slice().sort()).toEqual(["m-1", "m-2", "m-3"]);
  });

  it("an answer after discard writes nothing back", async () => {
    const r = recording();
    let release = () => {};
    const h = harness(undefined, {
      storage: r.storage,
      send: (b) => new Promise<SendResult>((res) => (release = () => res(answer(b, "applied")))),
    });
    h.outbox.enqueue(edit("t1"));
    const done = h.outbox.flush();
    await settle();
    h.outbox.discard();
    await settle();
    const atDiscard = r.commits.length;
    expect(r.commits.at(-1)).toEqual({ dropMutations: ["m-1"] });
    release();
    await done;
    await settle();
    expect(r.commits.slice(atDiscard).filter((c) => c.putMutations)).toEqual([]);
    expect(await stored(r.inner)).toEqual([]);
  });

  it("flush in the same tick as enqueue sends the mutation", async () => {
    const h = harness();
    const rejected: unknown[] = [];
    h.outbox.onRejected((m, e) => rejected.push([m.id, e]));
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    expect(h.sent).toEqual([["m-1"]]);
    expect(rejected).toEqual([]);
    expect(h.outbox.pending()).toEqual([]);
  });

  it("a send waits for the mutation's write", async () => {
    let finish: () => void = () => {};
    const inner = memoryStorage();
    const h = harness(undefined, {
      storage: { commit: (c) => new Promise<void>((res) => (finish = () => void inner.commit(c).then(res))) },
    });
    h.outbox.enqueue(edit("t1"));
    const done = h.outbox.flush();
    await settle();
    expect(h.sent).toEqual([]);
    finish();
    await settle();
    expect(h.sent).toEqual([["m-1"]]);
    finish(); // the applied write
    await settle();
    finish(); // the drop after the pull
    await done;
  });

  it("an edit enqueued while a send waits for the writes goes only after its own write commits", async () => {
    // Each commit stays open until the test resolves it, in order.
    const open: (() => void)[] = [];
    const committed = new Set<string>();
    const sentUnstored: string[] = [];
    const sent: string[][] = [];
    const h = harness(undefined, {
      storage: {
        commit: (c) =>
          new Promise<void>((res) =>
            open.push(() => {
              for (const m of c.putMutations ?? []) committed.add(m.mutation.id);
              res();
            }),
          ),
      },
      send: async (batch) => {
        for (const m of batch) if (!committed.has(m.id)) sentUnstored.push(m.id);
        sent.push(batch.map((m) => m.id));
        return answer(batch, "applied");
      },
    });
    h.outbox.enqueue(edit("t1"));
    const done = h.outbox.flush();
    await settle();
    // m-2 is enqueued while the loop waits for m-1's write.
    h.outbox.enqueue(edit("t2"));
    open.shift()!(); // m-1's put commits
    await settle();
    expect(sent).toEqual([]);
    open.shift()!(); // m-2's put commits
    await settle();
    expect(sent).toEqual([["m-1", "m-2"]]);
    expect(sentUnstored).toEqual([]);
    // The applied write and the drop after the pull.
    while (open.length > 0 || h.outbox.pending().length > 0) {
      open.shift()?.();
      await settle();
    }
    await done;
  });

  it("a failed write is reported and the mutation is still sent", async () => {
    const errors: unknown[] = [];
    const boom = new Error("disk full");
    const h = harness(undefined, {
      storage: { commit: async () => Promise.reject(boom) },
      onStorageError: (e) => errors.push(e),
    });
    h.outbox.enqueue(edit("t1"));
    await h.outbox.flush();
    await settle();
    expect(h.sent).toEqual([["m-1"]]);
    expect(h.outbox.pending()).toEqual([]);
    // unsent, applied, then dropped after the pull: three writes, three reports.
    expect(errors).toEqual([boom, boom, boom]);
  });

  it("initial unsent mutations are sent with their ids, initial applied ones show in pending() until a pull lands", async () => {
    const r = recording();
    const sentMutation = { id: "old-1", at: "2026-11-26T09:00:00.000Z", op: "task.update" as const, sid: "t1", fields: { title: "a" } };
    const waiting = { id: "old-2", at: "2026-11-26T09:01:00.000Z", op: "task.update" as const, sid: "t2", fields: { title: "b" } };
    await r.inner.commit({
      putMutations: [
        { mutation: waiting, state: "applied" },
        { mutation: sentMutation, state: "unsent" },
      ],
    });
    const h = harness(undefined, {
      storage: r.storage,
      initial: [
        { mutation: waiting, state: "applied" },
        { mutation: sentMutation, state: "unsent" },
      ],
    });
    // Restored without writing them again.
    expect(r.commits).toEqual([]);
    expect(h.outbox.pending().map((m) => m.id)).toEqual(["old-2", "old-1"]);
    expect(h.outbox.unsent().map((m) => m.id)).toEqual(["old-1"]);
    expect(h.clock.waiting()).toEqual([300]);
    await h.clock.tick(300);
    expect(h.sent).toEqual([["old-1"]]);
    expect(h.pulls()).toBe(1);
    expect(h.outbox.pending()).toEqual([]);
    expect(await stored(r.inner)).toEqual([]);
  });
});

describe("ready", () => {
  it("a send run waits for ready(): nothing is sent until it resolves, and the edit is stored at once", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const ready = vi.fn(() => gate);
    const r = recording();
    const h = harness(undefined, { ready, storage: r.storage });
    h.outbox.enqueue({ op: "task.update", sid: "t1", fields: { title: "a" } });
    await h.clock.tick(300);
    expect(ready).toHaveBeenCalled();
    expect(h.sent).toEqual([]);
    expect(await stored(r.inner)).toEqual([["m-1", "unsent"]]);
    open();
    await settle();
    expect(h.sent).toEqual([["m-1"]]);
  });

  it("a halt while waiting for ready() sends nothing once it resolves", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const h = harness(undefined, { ready: () => gate });
    h.outbox.enqueue({ op: "task.update", sid: "t1", fields: { title: "a" } });
    await h.clock.tick(300);
    h.outbox.halt();
    open();
    await settle();
    expect(h.sent).toEqual([]);
  });
});

describe("unsaved", () => {
  it("counts unsent edits until their storage write lands, and keeps those whose write failed", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let fail = false;
    const storage: Pick<SyncStorage, "commit"> = {
      async commit() {
        await held;
        if (fail) throw new Error("quota");
      },
    };
    const h = harness((b) => new Error(`offline ${b.length}`), { storage, onStorageError: () => {} });
    h.outbox.enqueue(edit("t1"));
    expect(h.outbox.unsaved()).toBe(1);
    release();
    await settle();
    expect(h.outbox.unsaved()).toBe(0);
    fail = true;
    h.outbox.enqueue(edit("t2"));
    await settle();
    expect(h.outbox.unsaved()).toBe(1);
  });

  it("an edit that leaves the queue is no longer unsaved, and restored edits never are", async () => {
    const storage: Pick<SyncStorage, "commit"> = { commit: () => Promise.reject(new Error("quota")) };
    const restored = { id: "old-1", at: "2026-11-26T09:00:00.000Z", op: "task.update" as const, sid: "t9", fields: { title: "x" } };
    const h = harness(undefined, { storage, onStorageError: () => {}, initial: [{ mutation: restored, state: "unsent" }] });
    expect(h.outbox.unsaved()).toBe(0);
    h.outbox.enqueue(edit("t1"));
    await settle();
    expect(h.outbox.unsaved()).toBe(1);
    await h.outbox.flush();
    expect(h.outbox.unsent()).toEqual([]);
    expect(h.outbox.unsaved()).toBe(0);
  });
});
