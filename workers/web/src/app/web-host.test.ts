import { afterEach, describe, expect, it, vi } from "vitest";
import { MirrorStore } from "../sync/store.ts";
import { UPLOAD_TIMEOUT_MS, REQUEST_TIMEOUT_MS } from "./api.ts";
import { createWebHost } from "./web-host.ts";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

class FakeWebSocket {
  static urls: string[] = [];
  constructor(url: string) {
    FakeWebSocket.urls.push(url);
  }
  send() {}
  close() {}
  addEventListener() {}
}

interface Fake {
  fetch: ReturnType<typeof vi.fn>;
  assign: ReturnType<typeof vi.fn>;
  clicks: Array<{ href: string; download: string }>;
  /** Event listeners on the window and the document, by type. */
  listeners: Map<string, Set<(e: Event) => void>>;
}

/** addEventListener/removeEventListener that record into `listeners`. */
function eventTarget(listeners: Fake["listeners"]) {
  return {
    addEventListener: (type: string, fn: (e: Event) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener: (type: string, fn: (e: Event) => void) => void listeners.get(type)?.delete(fn),
  };
}

function setup(opts: { localStorage?: () => Storage; answer?: (url: string, init?: RequestInit) => Response } = {}) {
  const fake: Fake = {
    fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (opts.answer) return opts.answer(url, init);
      if (url === "/bff/session") {
        const now = Math.floor(Date.now() / 1000);
        return json({ signed_in: true, expires_at: now + 3600, idle_minutes: 60, refresh_at: now + 1800, now, data_key: "k" });
      }
      return json({ ok: 1 });
    }),
    assign: vi.fn(),
    clicks: [],
    listeners: new Map(),
  };
  const win = {
    fetch: fake.fetch,
    location: { href: "https://web.example.com/app", assign: fake.assign },
    WebSocket: FakeWebSocket,
    document: {
      createElement: () => {
        const a = {
          href: "",
          download: "",
          click: () => fake.clicks.push({ href: a.href, download: a.download }),
        };
        return a;
      },
      visibilityState: "visible",
      ...eventTarget(fake.listeners),
    },
    ...eventTarget(fake.listeners),
    get localStorage(): Storage {
      if (opts.localStorage) return opts.localStorage();
      throw new Error("not set");
    },
  } as unknown as Window & typeof globalThis;
  const host = createWebHost({ win, store: new MirrorStore() });
  return { host, fake };
}

afterEach(() => vi.restoreAllMocks());

describe("createWebHost", () => {
  it("api requests /bff/api/<path> with the CSRF header on POST", async () => {
    const { host, fake } = setup();
    await host.transport.api("sync/info");
    expect(fake.fetch.mock.calls[0]![0]).toBe("/bff/api/sync/info");
    expect(fake.fetch.mock.calls[0]![1]?.method).toBeUndefined();
    await host.transport.api("sync/mutations", { method: "POST", body: "{}" });
    const [url, init] = fake.fetch.mock.calls[1]!;
    expect(url).toBe("/bff/api/sync/mutations");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("x-potem")).toBe("1");
    expect(init.body).toBe("{}");
  });

  it("requests give up after the 30 s timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const { host } = setup();
    await host.transport.api("sync/info");
    expect(timeout).toHaveBeenCalledWith(REQUEST_TIMEOUT_MS);
  });

  it("uploadAttachment sends the request sendUpload sends today, under the 10-minute timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const { host, fake } = setup();
    const file = new File(["abc"], "a b.png", { type: "image/png" });
    await host.transport.uploadAttachment({
      taskId: "t1",
      sid: "s1",
      file,
      name: "a b.png",
      signal: new AbortController().signal,
    });
    const [url, init] = fake.fetch.mock.calls[0]!;
    expect(url).toBe("/bff/api/attachments?task_id=t1&sid=s1&name=a+b.png");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("content-type")).toBe("image/png");
    expect(init.body).toBe(file);
    expect(timeout).toHaveBeenCalledWith(UPLOAD_TIMEOUT_MS);
    expect(timeout).not.toHaveBeenCalledWith(REQUEST_TIMEOUT_MS);

    await host.transport.uploadAttachment({
      taskId: "t1",
      sid: "s2",
      file: new Blob(["x"]),
      name: "n",
      signal: new AbortController().signal,
    });
    expect(new Headers(fake.fetch.mock.calls[1]![1].headers).get("content-type")).toBe("application/octet-stream");
  });

  it("attachmentUrl is /bff/api/attachments/<encoded id>, themeImageUrl /bff/api/theme-images/<encoded id>", () => {
    const { host } = setup();
    expect(host.transport.attachmentUrl("a/b c")).toBe("/bff/api/attachments/a%2Fb%20c");
    expect(host.transport.themeImageUrl("a/b c")).toBe("/bff/api/theme-images/a%2Fb%20c");
  });

  it("saveAttachment checks the session, then clicks a download anchor", async () => {
    const { host, fake } = setup();
    await host.transport.saveAttachment("a1", "report.pdf");
    expect(fake.fetch.mock.calls.map((c) => c[0])).toContain("/bff/session");
    expect(fake.clicks).toEqual([{ href: "/bff/api/attachments/a1", download: "report.pdf" }]);
  });

  it("saveAttachment does nothing when the session is over", async () => {
    const { host, fake } = setup({ answer: () => json({ signed_in: false }) });
    await host.transport.saveAttachment("a1", "report.pdf");
    expect(fake.clicks).toEqual([]);
    expect(host.session.signedOut).toBe(true);
  });

  it("previewAttachment checks the session first and returns the attachment URL, or null when signed out", async () => {
    const ok = setup();
    await expect(ok.host.transport.previewAttachment("a1")).resolves.toBe("/bff/api/attachments/a1");
    expect(ok.fake.fetch.mock.calls.map((c) => c[0])).toContain("/bff/session");
    const over = setup({ answer: () => json({ signed_in: false }) });
    await expect(over.host.transport.previewAttachment("a1")).resolves.toBeNull();
  });

  it("previewAttachment still returns the URL when the session check can't reach the BFF", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { host } = setup({
      answer: () => {
        throw new TypeError("network");
      },
    });
    await expect(host.transport.previewAttachment("a1")).resolves.toBe("/bff/api/attachments/a1");
  });

  it("session.signedOut reads the session client's state as it changes", async () => {
    let signedIn = true;
    const { host } = setup({
      answer: () => {
        const now = Math.floor(Date.now() / 1000);
        return signedIn
          ? json({ signed_in: true, expires_at: now + 3600, idle_minutes: 60, refresh_at: now + 1800, now, data_key: "k" })
          : json({ signed_in: false });
      },
    });
    expect(host.session.signedOut).toBe(false);
    await host.session.ensureFresh();
    expect(host.session.signedOut).toBe(false);
    signedIn = false;
    await host.session.ensureFresh();
    expect(host.session.signedOut).toBe(true);
  });

  it("session.onSignedOut calls back when the session ends, until unsubscribed", async () => {
    const { host } = setup({ answer: () => json({ signed_in: false }) });
    const kept = vi.fn();
    const dropped = vi.fn();
    host.session.onSignedOut(kept);
    host.session.onSignedOut(dropped)();
    await host.session.ensureFresh();
    expect(kept).toHaveBeenCalledTimes(1);
    expect(dropped).not.toHaveBeenCalled();
  });

  it("session.ensureFresh reads /bff/session: true while signed in, false once signed out", async () => {
    const ok = setup();
    await expect(ok.host.session.ensureFresh()).resolves.toBe(true);
    expect(ok.fake.fetch.mock.calls.map((c) => c[0])).toEqual(["/bff/session"]);
    const over = setup({ answer: () => json({ signed_in: false }) });
    await expect(over.host.session.ensureFresh()).resolves.toBe(false);
  });

  it("session.ensureFresh refreshes first when the access token is due", async () => {
    const { host, fake } = setup({
      answer: (url) => {
        if (url === "/bff/session/refresh") return new Response(null, { status: 204 });
        const now = Math.floor(Date.now() / 1000);
        return json({ signed_in: true, expires_at: now + 3600, idle_minutes: 60, refresh_at: now - 1, now, data_key: "k" });
      },
    });
    await expect(host.session.ensureFresh()).resolves.toBe(true);
    expect(fake.fetch.mock.calls.map((c) => `${c[1]?.method ?? "GET"} ${String(c[0])}`)).toEqual([
      "GET /bff/session",
      "POST /bff/session/refresh",
    ]);
  });

  it("session.watch reports activity on the page with X-Potem-Activity, and its stop function removes the listeners", async () => {
    const { host, fake } = setup();
    await host.session.ensureFresh(); // the session's limits, which watchSession checks against
    fake.fetch.mockClear();
    const stop = host.session.watch();
    expect(typeof stop).toBe("function");
    for (const fn of fake.listeners.get("pointerdown") ?? []) fn(new Event("pointerdown"));
    await vi.waitFor(() => expect(fake.fetch).toHaveBeenCalled());
    const [url, init] = fake.fetch.mock.calls[0]!;
    expect(url).toBe("/bff/session");
    expect(new Headers(init.headers).get("x-potem-activity")).toBe("1");
    stop();
    expect(fake.listeners.get("pointerdown")?.size ?? 0).toBe(0);
  });

  it("session.signOut posts /auth/logout with the CSRF header and ends the session", async () => {
    const { host, fake } = setup();
    await host.session.signOut();
    const [url, init] = fake.fetch.mock.calls[0]!;
    expect(url).toBe("/auth/logout");
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("x-potem")).toBe("1");
    expect(host.session.signedOut).toBe(true);
  });

  it("session.signOutReason is null while signed in, signed_out after signOut, expired when the BFF ends it", async () => {
    const out = setup();
    expect(out.host.session.signOutReason).toBeNull();
    const seen = vi.fn();
    out.host.session.onSignedOut(seen);
    await out.host.session.signOut();
    expect(out.host.session.signOutReason).toBe("signed_out");
    expect(seen).toHaveBeenCalledWith("signed_out");
    const over = setup({ answer: () => json({ signed_in: false }) });
    await over.host.session.ensureFresh();
    expect(over.host.session.signOutReason).toBe("expired");
  });

  it("session.signOut throws, still signed in, when the server refuses", async () => {
    const { host } = setup({ answer: () => json({ error: "nope" }, 500) });
    await expect(host.session.signOut()).rejects.toThrow();
    expect(host.session.signedOut).toBe(false);
  });

  it("signIn navigates to /auth/login with return_to", () => {
    const { host, fake } = setup();
    host.session.signIn("/lists/1?x=y");
    expect(fake.assign).toHaveBeenCalledWith("/auth/login?return_to=%2Flists%2F1%3Fx%3Dy");
  });

  it("openSocket opens wss to /bff/socket on the page's host", () => {
    FakeWebSocket.urls = [];
    const { host } = setup();
    host.openSocket();
    expect(FakeWebSocket.urls).toEqual(["wss://web.example.com/bff/socket"]);
  });

  it("hiddenSocketCloseMs is 5 minutes", () => {
    expect(setup().host.hiddenSocketCloseMs).toBe(5 * 60_000);
  });

  it("prefs is null when localStorage throws, and localStorage when it works", () => {
    expect(setup().host.prefs).toBeNull();
    const ls = { getItem: () => null, setItem: () => {}, removeItem: () => {} } as unknown as Storage;
    expect(setup({ localStorage: () => ls }).host.prefs).toBe(ls);
  });

  it("storage is an in-memory sync storage", () => {
    expect(setup().host.storage).toBeDefined();
  });
});
