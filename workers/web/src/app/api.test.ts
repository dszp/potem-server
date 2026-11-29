import { describe, expect, it, vi } from "vitest";
import { MirrorStore } from "../sync/store.ts";
import { UPLOAD_TIMEOUT_MS, createBffFetch, sendUpload, withTimeout } from "./api.ts";
import { createSessionClient } from "./session.ts";
import { SignedOutError } from "./host.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const refreshNeeded = () => json({ error: "session_refresh_needed" }, 401);

/**
 * A fake BFF: /bff/api answers from a queue (the last entry repeats), the
 * refresh answers 204. Records every request as "METHOD path [force]".
 */
function fakeBff(apiAnswers: Array<() => Response>) {
  const log: string[] = [];
  let i = 0;
  const fn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    log.push(`${method} ${url}${headers.get("x-potem-force") === "1" ? " force" : ""}`);
    if (url === "/bff/session/refresh") return new Response(null, { status: 204 });
    const answer = apiAnswers[Math.min(i++, apiAnswers.length - 1)];
    return answer();
  }) as unknown as typeof fetch;
  const store = new MirrorStore();
  store.applyPage([{ kind: "list", id: "l1", seq: 1, deleted: false, data: { name: "Example" } as never }]);
  const session = createSessionClient(fn, { store, locks: null, channel: null });
  const signedOut = vi.fn();
  session.onSignedOut(signedOut);
  return { log, store, session, signedOut, bffFetch: createBffFetch(fn, session) };
}

describe("bffFetch", () => {
  it("prefixes /bff/api/ and returns the response, whatever its status", async () => {
    const { bffFetch, log } = fakeBff([() => json({ error: "cursor_reset" }, 410)]);
    const res = await bffFetch("sync/changes?scope=active");
    expect(res.status).toBe(410);
    expect(log).toEqual(["GET /bff/api/sync/changes?scope=active"]);
  });

  it("passes a signal to the request, and an aborted request rejects", async () => {
    const seen: Array<AbortSignal | null | undefined> = [];
    const fn = vi.fn(async (_input: RequestInfo | URL, init: RequestInit = {}) => {
      seen.push(init.signal);
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }) as unknown as typeof fetch;
    const session = createSessionClient(fn, { store: new MirrorStore(), locks: null, channel: null });
    const bffFetch = createBffFetch(fn, session);
    const ctl = new AbortController();
    const pending = bffFetch("search?q=a", { signal: ctl.signal });
    ctl.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(seen).toEqual([ctl.signal]);
  });

  it("a request that gets no answer rejects with NetworkError, the fetch's error kept as its reason", async () => {
    const down = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    const session = createSessionClient(down, { store: new MirrorStore(), locks: null, channel: null });
    await expect(createBffFetch(down, session)("sync/info")).rejects.toMatchObject({
      name: "NetworkError",
      reason: expect.any(TypeError),
    });
  });

  it("on session_refresh_needed refreshes once and retries", async () => {
    const { bffFetch, log } = fakeBff([refreshNeeded, () => json({ ok: 1 })]);
    const res = await bffFetch("sync/info");
    expect(await res.json()).toEqual({ ok: 1 });
    expect(log).toEqual(["GET /bff/api/sync/info", "POST /bff/session/refresh", "GET /bff/api/sync/info"]);
  });

  it("ten parallel calls needing a refresh share one refresh", async () => {
    let n = 0;
    const { bffFetch, log } = fakeBff([() => (n++ < 10 ? refreshNeeded() : json({ ok: 1 }))]);
    const all = await Promise.all(Array.from({ length: 10 }, () => bffFetch("sync/info")));
    expect(all.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(log.filter((l) => l.startsWith("POST"))).toEqual(["POST /bff/session/refresh"]);
  });

  it("after session_refresh_needed twice, forces one refresh and retries", async () => {
    const { bffFetch, log, signedOut } = fakeBff([refreshNeeded, refreshNeeded, () => json({ ok: 1 })]);
    const res = await bffFetch("sync/info");
    expect(res.status).toBe(200);
    expect(log).toEqual([
      "GET /bff/api/sync/info",
      "POST /bff/session/refresh",
      "GET /bff/api/sync/info",
      "POST /bff/session/refresh force",
      "GET /bff/api/sync/info",
    ]);
    expect(signedOut).not.toHaveBeenCalled();
  });

  it("after session_refresh_needed three times, signs out and stops", async () => {
    const { bffFetch, log, signedOut, store } = fakeBff([refreshNeeded]);
    await expect(bffFetch("sync/info")).rejects.toBeInstanceOf(SignedOutError);
    expect(log).toEqual([
      "GET /bff/api/sync/info",
      "POST /bff/session/refresh",
      "GET /bff/api/sync/info",
      "POST /bff/session/refresh force",
      "GET /bff/api/sync/info",
    ]);
    expect(signedOut).toHaveBeenCalledTimes(1);
    expect(store.lists()).toHaveLength(0);
  });

  it("on signed_out clears the store, fires onSignedOut once and throws", async () => {
    const { bffFetch, log, signedOut, store } = fakeBff([() => json({ error: "signed_out" }, 401)]);
    await expect(bffFetch("sync/info")).rejects.toBeInstanceOf(SignedOutError);
    await expect(bffFetch("sync/info")).rejects.toBeInstanceOf(SignedOutError);
    expect(signedOut).toHaveBeenCalledTimes(1);
    expect(store.lists()).toHaveLength(0);
    // Once signed out, nothing more is sent.
    expect(log).toEqual(["GET /bff/api/sync/info"]);
  });

  it("drops a response that lands after the page signed out", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { session } = fakeBff([() => json({ ok: 1 })]);
    const slow = createBffFetch(
      (async () => {
        await gate;
        return json({ ok: 1 });
      }) as unknown as typeof fetch,
      session,
    );
    const pending = slow("sync/changes");
    session.markSignedOut();
    release();
    await expect(pending).rejects.toBeInstanceOf(SignedOutError);
  });

  it("a POST sends X-Potem, a JSON content type and the body", async () => {
    const seen: RequestInit[] = [];
    const fn = vi.fn(async (_input: RequestInfo | URL, init: RequestInit = {}) => {
      seen.push(init);
      return json({ ok: 1 });
    }) as unknown as typeof fetch;
    const session = createSessionClient(fn, { store: new MirrorStore(), locks: null, channel: null });
    const res = await createBffFetch(fn, session)("sync/mutations", { method: "POST", body: '{"a":1}' });
    expect(res.status).toBe(200);
    expect(fn).toHaveBeenCalledWith("/bff/api/sync/mutations", expect.anything());
    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe("POST");
    expect(seen[0]!.body).toBe('{"a":1}');
    const headers = new Headers(seen[0]!.headers);
    expect(headers.get("x-potem")).toBe("1");
    expect(headers.get("content-type")).toBe("application/json");
  });

  it("a GET sends no X-Potem header, body or method", async () => {
    const seen: Array<RequestInit | undefined> = [];
    const fn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen.push(init);
      return json({ ok: 1 });
    }) as unknown as typeof fetch;
    const session = createSessionClient(fn, { store: new MirrorStore(), locks: null, channel: null });
    await createBffFetch(fn, session)("sync/info");
    expect(seen).toEqual([undefined]);
  });

  it("a POST that needs a refresh is sent again with the same body", async () => {
    const bodies: unknown[] = [];
    const log: string[] = [];
    let i = 0;
    const fn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      log.push(`${init.method ?? "GET"} ${url}`);
      if (url === "/bff/session/refresh") return new Response(null, { status: 204 });
      bodies.push(init.body);
      return i++ === 0 ? refreshNeeded() : json({ ok: 1 });
    }) as unknown as typeof fetch;
    const session = createSessionClient(fn, { store: new MirrorStore(), locks: null, channel: null });
    const res = await createBffFetch(fn, session)("sync/mutations", { method: "POST", body: "[1]" });
    expect(res.status).toBe(200);
    expect(log).toEqual(["POST /bff/api/sync/mutations", "POST /bff/session/refresh", "POST /bff/api/sync/mutations"]);
    expect(bodies).toEqual(["[1]", "[1]"]);
  });

  it("a POST answered signed_out signs out and throws", async () => {
    const { bffFetch, log, signedOut } = fakeBff([() => json({ error: "signed_out" }, 401)]);
    await expect(bffFetch("sync/mutations", { method: "POST", body: "{}" })).rejects.toBeInstanceOf(SignedOutError);
    expect(signedOut).toHaveBeenCalledTimes(1);
    expect(log).toEqual(["POST /bff/api/sync/mutations"]);
  });

  it("passes a 401 with another error through", async () => {
    const { bffFetch, signedOut } = fakeBff([() => json({ error: "something_else" }, 401)]);
    expect((await bffFetch("sync/info")).status).toBe(401);
    expect(signedOut).not.toHaveBeenCalled();
  });
});

describe("sendUpload", () => {
  function recording(answers: Array<() => Response>) {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    let i = 0;
    const fn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      if (url === "/bff/session/refresh") return new Response(null, { status: 204 });
      seen.push({ url, init });
      return answers[Math.min(i++, answers.length - 1)]!();
    }) as unknown as typeof fetch;
    const session = createSessionClient(fn, { store: new MirrorStore(), locks: null, channel: null });
    return { seen, bff: createBffFetch(fn, session) };
  }

  it("posts the file's bytes to /bff/api/attachments with the task, sid and name in the query", async () => {
    const { seen, bff } = recording([() => json({ status: "applied", sid: "s-1", cursor: "1" })]);
    const file = new File(["made-up"], "plan & notes.txt", { type: "text/plain" });
    const signal = new AbortController().signal;
    const res = await sendUpload(bff, { taskId: "t-1", sid: "s-1", file, name: file.name, signal });
    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.init.signal).toBe(signal);
    const url = new URL(seen[0]!.url, "https://example.com");
    expect(url.pathname).toBe("/bff/api/attachments");
    expect([...url.searchParams]).toEqual([["task_id", "t-1"], ["sid", "s-1"], ["name", "plan & notes.txt"]]);
    expect(seen[0]!.init.method).toBe("POST");
    expect(seen[0]!.init.body).toBe(file);
    const headers = new Headers(seen[0]!.init.headers);
    expect(headers.get("x-potem")).toBe("1");
    expect(headers.get("content-type")).toBe("text/plain");
  });

  it("sends a file of unknown type as application/octet-stream", async () => {
    const { seen, bff } = recording([() => json({ status: "applied" })]);
    const file = new File(["x"], "blob");
    await sendUpload(bff, { taskId: "t-1", sid: "s-1", file, name: "blob", signal: new AbortController().signal });
    expect(new Headers(seen[0]!.init.headers).get("content-type")).toBe("application/octet-stream");
  });

  it("after session_refresh_needed sends the same bytes again", async () => {
    const { seen, bff } = recording([refreshNeeded, () => json({ status: "applied" })]);
    const file = new File(["x"], "a.txt");
    const res = await sendUpload(bff, { taskId: "t-1", sid: "s-1", file, name: "a.txt", signal: new AbortController().signal });
    expect(res.status).toBe(200);
    expect(seen.map((s) => s.init.body)).toEqual([file, file]);
  });

  it("gives an upload longer than the page's 30 s request timeout", () => {
    expect(UPLOAD_TIMEOUT_MS).toBeGreaterThan(30_000);
  });
});

describe("withTimeout", () => {
  /** A timeout signal the test fires by hand, recording the delay it was made with. */
  function manualTimeout() {
    const made: number[] = [];
    const controllers: AbortController[] = [];
    const timeoutSignal = (ms: number) => {
      made.push(ms);
      const c = new AbortController();
      controllers.push(c);
      return c.signal;
    };
    const fire = () => controllers.at(-1)!.abort(new DOMException("The operation timed out.", "TimeoutError"));
    return { made, timeoutSignal, fire };
  }
  /** A fetch that never answers on its own; it rejects with the signal's reason when aborted. */
  function hangingFetch() {
    const seen: RequestInit[] = [];
    const fn = vi.fn((_input: RequestInfo | URL, init: RequestInit = {}) => {
      seen.push(init);
      return new Promise<Response>((_resolve, reject) => {
        // As fetch does: an already-aborted signal rejects at once.
        if (init.signal?.aborted) reject(init.signal.reason);
        init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      });
    }) as unknown as typeof fetch;
    return { fn, seen };
  }

  it("gives every request a 30 s timeout, and a hung request rejects with TimeoutError when it fires", async () => {
    const t = manualTimeout();
    const { fn } = hangingFetch();
    const timed = withTimeout(fn, undefined, t.timeoutSignal);
    const pending = timed("/bff/session");
    expect(t.made).toEqual([30_000]);
    t.fire();
    await expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("a timeout reaches bffFetch's caller as a TimeoutError (retryable, not a sign-out)", async () => {
    const t = manualTimeout();
    const { fn } = hangingFetch();
    const timed = withTimeout(fn, undefined, t.timeoutSignal);
    const session = createSessionClient(timed, { store: new MirrorStore(), locks: null, channel: null });
    const pending = createBffFetch(timed, session)("sync/mutations", { method: "POST", body: "{}" });
    t.fire();
    await expect(pending).rejects.toMatchObject({ name: "NetworkError", reason: { name: "TimeoutError" } });
    expect(session.signedOut).toBe(false);
  });

  it("still aborts when the caller's signal does", async () => {
    const t = manualTimeout();
    const { fn } = hangingFetch();
    const ctl = new AbortController();
    const pending = withTimeout(fn, undefined, t.timeoutSignal)("/bff/api/search?q=a", { signal: ctl.signal });
    ctl.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("without AbortSignal.any (Safari before 17.4), either signal still aborts the request", async () => {
    const original = AbortSignal.any;
    Object.defineProperty(AbortSignal, "any", { value: undefined, configurable: true, writable: true });
    try {
      const t = manualTimeout();
      const { fn } = hangingFetch();
      const ctl = new AbortController();
      const byCaller = withTimeout(fn, undefined, t.timeoutSignal)("/a", { signal: ctl.signal });
      ctl.abort();
      await expect(byCaller).rejects.toMatchObject({ name: "AbortError" });

      const t2 = manualTimeout();
      const byTimeout = withTimeout(fn, undefined, t2.timeoutSignal)("/b", { signal: new AbortController().signal });
      t2.fire();
      await expect(byTimeout).rejects.toMatchObject({ name: "TimeoutError" });

      // A signal already aborted aborts at once.
      const done = new AbortController();
      done.abort();
      await expect(withTimeout(fn, undefined, manualTimeout().timeoutSignal)("/c", { signal: done.signal })).rejects.toMatchObject({
        name: "AbortError",
      });
    } finally {
      Object.defineProperty(AbortSignal, "any", { value: original, configurable: true, writable: true });
    }
  });

  it("keeps the request's method, headers and body", async () => {
    const t = manualTimeout();
    const seen: RequestInit[] = [];
    const fn = vi.fn(async (_input: RequestInfo | URL, init: RequestInit = {}) => {
      seen.push(init);
      return json({ ok: 1 });
    }) as unknown as typeof fetch;
    await withTimeout(fn, 5, t.timeoutSignal)("/x", { method: "POST", headers: { "x-potem": "1" }, body: "b" });
    expect(t.made).toEqual([5]);
    expect(seen[0]).toMatchObject({ method: "POST", headers: { "x-potem": "1" }, body: "b" });
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);
  });
});
