import { describe, expect, it } from "vitest";
import { MAX_FAILED_ANSWERS, MAX_FAILING_MS } from "../sync/outbox.ts";
import { type UploadRequest, UPLOAD_MAX_BYTES, createUploader } from "./uploads.ts";

interface Sent {
  req: UploadRequest;
  answer(status: number, body?: unknown): void;
  fail(err?: unknown): void;
}

// Lets every pending promise and Response body read run.
const tick = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

function harness(opts: { pull?: () => Promise<void>; holdSleeps?: boolean } = {}) {
  const sent: Sent[] = [];
  // Tasks the server doesn't have yet; every other task is ready.
  const notReady = new Set<string>();
  const sleeps: number[] = [];
  // With holdSleeps, a backoff lasts until wake() is called.
  const sleepers: Array<() => void> = [];
  let clock = 0;
  const done: string[] = [];
  let pulls = 0;
  let n = 0;
  const uploader = createUploader({
    send: (req) =>
      new Promise<Response>((resolve, reject) => {
        sent.push({
          req,
          answer: (status, body) => resolve(new Response(body === undefined ? null : JSON.stringify(body), { status })),
          fail: (err = new TypeError("Failed to fetch")) => reject(err),
        });
      }),
    pullAfter: () => {
      pulls += 1;
      return opts.pull ? opts.pull() : Promise.resolve();
    },
    sleep: (ms) => {
      sleeps.push(ms);
      return opts.holdSleeps ? new Promise<void>((r) => sleepers.push(r)) : Promise.resolve();
    },
    now: () => clock,
    ready: (taskId) => !notReady.has(taskId),
    newSid: () => `sid-${++n}`,
    onDone: (u) => done.push(`${u.sid}:${u.state}`),
  });
  return {
    uploader, sent, sleeps, done, pulls: () => pulls,
    wake: () => sleepers.shift()?.(),
    advance: (ms: number) => (clock += ms),
    notReady,
  };
}

const file = (name: string, text = "made-up bytes") => new File([text], name, { type: "text/plain" });
const applied = (sid: string) => ({ status: "applied", sid, cursor: "9" });

describe("createUploader", () => {
  it("holds an upload until the server has its task, then sends it on recheck", async () => {
    const h = harness();
    h.notReady.add("task-new");
    const u = h.uploader.add("task-new", file("a.txt"));
    expect(u).toMatchObject({ state: "waiting" });
    await tick();
    h.uploader.recheck();
    await tick();
    expect(h.sent).toEqual([]);
    expect(h.uploader.unsent()).toBe(1);
    h.notReady.delete("task-new");
    h.uploader.recheck();
    await tick();
    expect(h.sent.map((s) => s.req.taskId)).toEqual(["task-new"]);
    h.sent[0]!.answer(200, applied("sid-1"));
    await tick();
    h.uploader.recheck();
    await tick();
    expect(h.sent).toHaveLength(1);
    expect(h.uploader.pending()).toEqual([]);
  });

  it("sends an upload for a ready task past one that is held", async () => {
    const h = harness();
    h.notReady.add("task-new");
    h.uploader.add("task-new", file("held.txt"));
    h.uploader.add("task-1", file("ready.txt"));
    await tick();
    expect(h.sent.map((s) => s.req.name)).toEqual(["ready.txt"]);
    expect(h.uploader.pending().map((u) => u.state)).toEqual(["waiting", "sending"]);
  });

  it("abandon() fails a held upload as unknown_task without sending it", async () => {
    const h = harness();
    h.notReady.add("task-new");
    h.uploader.add("task-new", file("a.txt"));
    h.uploader.add("task-1", file("b.txt"));
    await tick();
    h.uploader.abandon("task-new");
    await tick();
    expect(h.sent.map((s) => s.req.taskId)).toEqual(["task-1"]);
    expect(h.uploader.pending()[0]).toMatchObject({ sid: "sid-1", state: "failed", error: "unknown_task" });
    expect(h.done).toEqual(["sid-1:failed"]);
    // A later recheck doesn't revive it.
    h.notReady.delete("task-new");
    h.uploader.recheck();
    await tick();
    expect(h.sent.map((s) => s.req.taskId)).toEqual(["task-1"]);
  });

  it("abandon() leaves an upload alone once it has been sent", async () => {
    const h = harness();
    h.uploader.add("task-1", file("a.txt"));
    await tick();
    h.uploader.abandon("task-1");
    expect(h.uploader.pending()[0]?.state).toBe("sending");
  });

  it("sends one upload at a time, in the order they were added", async () => {
    const h = harness();
    const a = h.uploader.add("task-1", file("first.txt"));
    const b = h.uploader.add("task-1", file("second.txt"));
    expect(a).toMatchObject({ sid: "sid-1", taskId: "task-1", name: "first.txt", state: "sending" });
    expect(b).toMatchObject({ sid: "sid-2", state: "waiting" });
    await tick();
    expect(h.sent.map((s) => s.req.sid)).toEqual(["sid-1"]);
    h.sent[0]!.answer(200, applied("sid-1"));
    await tick();
    expect(h.sent.map((s) => s.req.sid)).toEqual(["sid-1", "sid-2"]);
    expect(h.sent[1]!.req).toMatchObject({ taskId: "task-1", name: "second.txt" });
  });

  it("retries a 503 after the backoff with the same sid and the same bytes", async () => {
    const h = harness();
    const f = file("report.txt");
    h.uploader.add("task-1", f);
    await tick();
    h.sent[0]!.answer(503, { error: "write_busy", retry: true });
    await tick();
    expect(h.sleeps).toEqual([1000]);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]!.req.sid).toBe(h.sent[0]!.req.sid);
    expect(h.sent[1]!.req.file).toBe(f);
    expect(h.sent[0]!.req.file).toBe(f);
    h.sent[1]!.answer(200, applied("sid-1"));
    await tick();
    expect(h.uploader.pending()).toEqual([]);
    expect(h.done).toEqual(["sid-1:sending"]);
  });

  it("retries a network failure, a 502 and a 409 in_progress, backing off further each time", async () => {
    const h = harness();
    h.uploader.add("task-1", file("a.txt"));
    await tick();
    h.sent[0]!.fail();
    await tick();
    h.sent[1]!.answer(502);
    await tick();
    h.sent[2]!.answer(409, { error: "in_progress", retry: true });
    await tick();
    expect(h.sleeps).toEqual([1000, 2000, 4000]);
    expect(new Set(h.sent.map((s) => s.req.sid))).toEqual(new Set(["sid-1"]));
    expect(h.uploader.pending()[0]?.state).toBe("sending");
  });

  it("fails sid_in_use without retrying and goes on to the next upload", async () => {
    const h = harness();
    h.uploader.add("task-1", file("a.txt"));
    h.uploader.add("task-1", file("b.txt"));
    await tick();
    h.sent[0]!.answer(409, { error: "sid_in_use" });
    await tick();
    expect(h.sleeps).toEqual([]);
    expect(h.uploader.pending()[0]).toMatchObject({ sid: "sid-1", state: "failed", error: "sid_in_use" });
    expect(h.done).toEqual(["sid-1:failed"]);
    expect(h.sent.map((s) => s.req.sid)).toEqual(["sid-1", "sid-2"]);
    expect(h.uploader.unsent()).toBe(1);
  });

  it("fails ambiguous_create without retrying", async () => {
    const h = harness();
    h.uploader.add("task-1", file("a.txt"));
    await tick();
    h.sent[0]!.answer(409, { error: "ambiguous_create" });
    await tick();
    expect(h.sleeps).toEqual([]);
    expect(h.sent).toHaveLength(1);
    expect(h.uploader.pending()[0]).toMatchObject({ state: "failed", error: "ambiguous_create" });
  });

  it("gives up after as many retryable answers as the outbox allows", async () => {
    const h = harness();
    h.uploader.add("task-1", file("a.txt"));
    h.uploader.add("task-1", file("b.txt"));
    for (let i = 0; i < MAX_FAILED_ANSWERS; i++) {
      await tick();
      h.sent.at(-1)!.answer(503, { error: "write_busy", retry: true });
    }
    await tick();
    expect(h.uploader.pending()[0]?.state).not.toBe("failed");
    h.sent.at(-1)!.answer(503, { error: "write_busy", retry: true });
    await tick();
    expect(h.sent.filter((x) => x.req.sid === "sid-1")).toHaveLength(MAX_FAILED_ANSWERS + 1);
    expect(h.uploader.pending()[0]).toMatchObject({ sid: "sid-1", state: "failed", error: "write_busy" });
    // The queue moves on.
    expect(h.sent.at(-1)!.req.sid).toBe("sid-2");
  });

  it("gives up once retryable answers have gone on longer than the outbox allows", async () => {
    const h = harness();
    h.uploader.add("task-1", file("a.txt"));
    await tick();
    h.sent[0]!.answer(409, { error: "in_progress", retry: true });
    await tick();
    h.advance(MAX_FAILING_MS + 1);
    h.sent[1]!.answer(502, { error: "graph_unavailable", retry: true });
    await tick();
    expect(h.sent).toHaveLength(2);
    expect(h.uploader.pending()[0]).toMatchObject({ state: "failed", error: "graph_unavailable" });
  });

  it("keeps retrying network failures without a limit", async () => {
    const h = harness();
    h.uploader.add("task-1", file("a.txt"));
    for (let i = 0; i < MAX_FAILED_ANSWERS + 3; i++) {
      await tick();
      h.sent.at(-1)!.fail();
    }
    h.advance(MAX_FAILING_MS + 1);
    await tick();
    h.sent.at(-1)!.fail();
    await tick();
    expect(h.uploader.pending()[0]?.state).not.toBe("failed");
    expect(h.sent).toHaveLength(MAX_FAILED_ANSWERS + 5);
  });

  it("dismiss during the wait between attempts cancels the retry and frees the queue", async () => {
    const h = harness({ holdSleeps: true });
    h.uploader.add("task-1", file("a.txt"));
    h.uploader.add("task-1", file("b.txt"));
    await tick();
    h.sent[0]!.answer(503);
    await tick();
    expect(h.sleeps).toEqual([1000]);
    expect(h.uploader.pending()[0]).toMatchObject({ sid: "sid-1", state: "waiting" });
    h.uploader.dismiss("sid-1");
    await tick();
    expect(h.uploader.pending().map((u) => u.sid)).toEqual(["sid-2"]);
    expect(h.sent.map((x) => x.req.sid)).toEqual(["sid-1", "sid-2"]);
    h.wake(); // the old backoff ending late sends nothing
    await tick();
    expect(h.sent).toHaveLength(2);
  });

  it("dismiss can't call back an upload whose request is open", async () => {
    const h = harness();
    h.uploader.add("task-1", file("a.txt"));
    await tick();
    h.uploader.dismiss("sid-1");
    expect(h.uploader.pending()).toHaveLength(1);
  });

  it("refuses an empty file without sending it", async () => {
    const h = harness();
    expect(h.uploader.add("task-1", new File([], "empty.txt"))).toEqual({ refused: "empty" });
    await tick();
    expect(h.sent).toEqual([]);
  });

  it("drop() aborts the request in flight", async () => {
    const h = harness();
    h.uploader.add("task-1", file("a.txt"));
    await tick();
    expect(h.sent[0]!.req.signal.aborted).toBe(false);
    h.uploader.drop();
    expect(h.sent[0]!.req.signal.aborted).toBe(true);
  });

  it("ends a 502 the server says won't succeed (retry: false)", async () => {
    const h = harness();
    h.uploader.add("task-1", file("a.txt"));
    await tick();
    h.sent[0]!.answer(502, { error: "graph_403", retry: false });
    await tick();
    expect(h.sleeps).toEqual([]);
    expect(h.uploader.pending()[0]).toMatchObject({ state: "failed", error: "graph_403" });
  });

  it("gives an answer without an error string a reason of its own", async () => {
    const h = harness();
    h.uploader.add("task-1", file("a.txt"));
    await tick();
    h.sent[0]!.answer(404);
    await tick();
    expect(h.uploader.pending()[0]).toMatchObject({ state: "failed", error: "http_404" });
  });

  it("refuses a file over 25 MiB without sending it, and takes one of exactly 25 MiB", async () => {
    const h = harness();
    const big = { name: "big.bin", size: UPLOAD_MAX_BYTES + 1, type: "" } as File;
    expect(UPLOAD_MAX_BYTES).toBe(26_214_400);
    expect(h.uploader.add("task-1", big)).toEqual({ refused: "too_large" });
    expect(h.uploader.add("task-1", { name: "26.bin", size: 26 * 1024 * 1024, type: "" } as File)).toEqual({ refused: "too_large" });
    await tick();
    expect(h.sent).toEqual([]);
    expect(h.uploader.pending()).toEqual([]);
    const edge = { name: "edge.bin", size: UPLOAD_MAX_BYTES, type: "" } as File;
    expect(h.uploader.add("task-1", edge)).toMatchObject({ state: "sending" });
  });

  it("keeps an applied upload until a pull after the answer succeeds, retrying a failed pull", async () => {
    const pulls: Array<{ ok(): void; fail(): void }> = [];
    const h = harness({
      pull: () => new Promise<void>((ok, fail) => pulls.push({ ok, fail: () => fail(new Error("offline")) })),
    });
    h.uploader.add("task-1", file("a.txt"));
    await tick();
    h.sent[0]!.answer(200, { status: "duplicate", sid: "sid-1", cursor: "9" });
    await tick();
    expect(h.pulls()).toBe(1);
    expect(h.uploader.pending()).toHaveLength(1);
    expect(h.uploader.unsent()).toBe(0);
    pulls[0]!.fail();
    await tick();
    expect(h.sleeps).toEqual([2000]);
    expect(h.uploader.pending()).toHaveLength(1);
    pulls[1]!.ok();
    await tick();
    expect(h.uploader.pending()).toEqual([]);
  });

  it("drop() returns how many were unsent and sends nothing more", async () => {
    const h = harness();
    h.uploader.add("task-1", file("a.txt"));
    h.uploader.add("task-1", file("b.txt"));
    h.uploader.add("task-2", file("c.txt"));
    await tick();
    expect(h.uploader.unsent()).toBe(3);
    expect(h.uploader.drop()).toBe(3);
    expect(h.uploader.pending()).toEqual([]);
    h.sent[0]!.answer(503);
    await tick();
    expect(h.sent).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    expect(h.uploader.add("task-1", file("d.txt"))).toEqual({ refused: "stopped" });
    await tick();
    expect(h.sent).toHaveLength(1);
  });

  it("dismiss removes a failed upload and tells subscribers", async () => {
    const h = harness();
    let calls = 0;
    h.uploader.subscribe(() => calls++);
    h.uploader.add("task-1", file("a.txt"));
    await tick();
    h.sent[0]!.answer(409, { error: "list_excluded" });
    await tick();
    const before = calls;
    h.uploader.dismiss("sid-1");
    expect(h.uploader.pending()).toEqual([]);
    expect(calls).toBe(before + 1);
  });
});
