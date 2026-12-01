import { IDBFactory } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MirrorStore } from "../sync/store.ts";
import { UPLOAD_TIMEOUT_MS, REQUEST_TIMEOUT_MS } from "./api.ts";
import { beginStart, readSavedStart } from "./start.ts";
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

function setup(
  opts: {
    localStorage?: () => Storage;
    answer?: (url: string, init?: RequestInit) => Response | Promise<Response>;
    indexedDB?: () => IDBFactory;
  } = {},
) {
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
    get indexedDB(): IDBFactory {
      if (opts.indexedDB) return opts.indexedDB();
      throw new Error("not set");
    },
    crypto,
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

  it("readThemeImage GETs /bff/api/theme-images/<encoded id> under the long timeout, not the 30 s one", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const { host, fake } = setup();
    await host.transport.readThemeImage("a/b");
    expect(fake.fetch.mock.calls[0]![0]).toBe("/bff/api/theme-images/a%2Fb");
    expect(fake.fetch.mock.calls[0]![1]?.method).toBeUndefined();
    expect(timeout).toHaveBeenCalledWith(UPLOAD_TIMEOUT_MS);
    expect(timeout).not.toHaveBeenCalledWith(REQUEST_TIMEOUT_MS);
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

});

describe("createWebHost: openStorage", () => {
  const DATA_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";

  function memoryStorage(): Storage {
    const map = new Map<string, string>();
    return {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => void map.set(k, v),
      removeItem: (k: string) => void map.delete(k),
    } as unknown as Storage;
  }

  function storageSetup(over: { session?: () => Response; logout?: () => Response | Promise<Response> } = {}) {
    const idb = new IDBFactory();
    const ls = memoryStorage();
    let session =
      over.session ??
      (() => {
        const now = Math.floor(Date.now() / 1000);
        return json({ signed_in: true, expires_at: now + 3600, idle_minutes: 60, refresh_at: now + 1800, now, data_key: DATA_KEY });
      });
    const { host, fake } = setup({
      localStorage: () => ls,
      indexedDB: () => idb,
      answer: (url) => {
        if (url === "/bff/session") return session();
        if (url === "/bff/api/sync/info") return json({ server_id: "srv-w", timezone: "UTC", capabilities: {} });
        // The BFF answers a sign-out 204 (src/bff/auth.ts handleLogout).
        if (url === "/auth/logout") return (over.logout ?? (() => new Response(null, { status: 204 })))();
        return json({});
      },
    });
    return { host, fake, idb, ls, setSession: (fn: () => Response) => (session = fn) };
  }

  const names = async (idb: IDBFactory) => (await idb.databases()).map((d) => d.name);
  /** Waits for `check` to hold, up to a second. */
  async function eventually(check: () => Promise<boolean>) {
    for (let i = 0; i < 100; i++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("timed out");
  }

  it("opens potem-<server_id> with the session's data_key and remembers the server", async () => {
    const { host, fake, idb, ls } = storageSetup();
    const opened = await host.openStorage();
    expect(opened.offline).toBe(false);
    expect(opened.saved.rows).toEqual([]);
    expect(await names(idb)).toEqual(["potem-srv-w"]);
    expect(ls.getItem("potem.server_id")).toBe("srv-w");
    expect(await opened.keyCheck).toEqual({ status: "same" });
    expect(typeof opened.acknowledgeWrongServer).toBe("function");
    expect(await opened.recheck()).toEqual({ status: "same" });
    const urls = fake.fetch.mock.calls.map((c) => String(c[0]));
    expect(urls.filter((u) => u === "/bff/session")).toHaveLength(1);
    expect(urls).toContain("/bff/api/sync/info");
  });

  it("the next page opens the same database offline, before the network", async () => {
    const first = storageSetup();
    await (await first.host.openStorage()).storage.commit({ cursor: "c1", complete: true });
    const { host, fake } = setup({
      localStorage: () => first.ls,
      indexedDB: () => first.idb,
      answer: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    const opened = await host.openStorage();
    expect(opened.offline).toBe(true);
    expect(opened.saved.cursor).toBe("c1");
    expect(fake.fetch.mock.calls.map((c) => String(c[0]))).not.toContain("/bff/api/sync/info");
  });

  it("an explicit sign-out deletes the database and forgets the server id", async () => {
    const { host, idb, ls } = storageSetup();
    await host.openStorage();
    await host.session.signOut();
    await eventually(async () => (await names(idb)).length === 0);
    expect(ls.getItem("potem.server_id")).toBeNull();
  });

  it("an explicit sign-out that gets no answer still deletes the database and forgets the server id", async () => {
    const { host, idb, ls } = storageSetup({
      logout: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    await host.openStorage();
    await host.session.signOut();
    expect(host.session.signOutReason).toBe("signed_out");
    // The cookie is still in the browser: the sign-out stays pending until the server hears it.
    expect(host.session.signOutPending).toBe(true);
    expect(ls.getItem("potem.pending_logout")).toBe("1");
    await eventually(async () => (await names(idb)).length === 0);
    expect(ls.getItem("potem.server_id")).toBeNull();
  });

  it("a sign-out is pending from the moment it starts, so a tab closed mid-request still finishes it", async () => {
    const { host, ls } = storageSetup({ logout: () => new Promise<Response>(() => {}) });
    await host.openStorage();
    void host.session.signOut();
    expect(ls.getItem("potem.pending_logout")).toBe("1");
  });

  it("a sign-out the server refuses clears the pending mark and stays signed in", async () => {
    const { host, ls } = storageSetup({ logout: () => new Response(null, { status: 403 }) });
    await host.openStorage();
    await expect(host.session.signOut()).rejects.toThrow();
    expect(host.session.signedOut).toBe(false);
    expect(ls.getItem("potem.pending_logout")).toBeNull();
  });

  it("Sign out after the session expired deletes the kept data, as discardSaved does", async () => {
    const { host, idb, ls, setSession } = storageSetup();
    await host.openStorage();
    setSession(() => json({ signed_in: false }));
    await host.session.ensureFresh();
    expect(host.session.signOutReason).toBe("expired");
    await host.session.signOut();
    expect(await names(idb)).toEqual([]);
    expect(ls.getItem("potem.server_id")).toBeNull();
    expect(ls.getItem("potem.pending_logout")).toBeNull();
  });

  it("an answered sign-out leaves nothing pending", async () => {
    const { host, ls } = storageSetup();
    await host.openStorage();
    await host.session.signOut();
    expect(host.session.signOutPending).toBe(false);
    expect(ls.getItem("potem.pending_logout")).toBeNull();
  });

  /** A page whose prefs say a sign-out is pending; `logout` answers its POSTs. */
  function pendingSetup(logout: () => Response) {
    const s = storageSetup({ logout });
    s.ls.setItem("potem.pending_logout", "1");
    const calls = () => s.fake.fetch.mock.calls.map((c) => `${(c[1] as RequestInit | undefined)?.method ?? "GET"} ${String(c[0])}`);
    return { ...s, calls };
  }
  const offline = () => {
    throw new TypeError("Failed to fetch");
  };

  it("a pending flag makes the next start POST logout before any session read", async () => {
    const { host, ls, calls, idb } = pendingSetup(() => json({ error: "signed_out" }, 401));
    expect(await beginStart(host)).toEqual({ signedOut: "finished" });
    expect(calls()).toEqual(["POST /auth/logout"]);
    expect(ls.getItem("potem.pending_logout")).toBeNull();
    expect(host.session.signOutPending).toBe(false);
    expect(await names(idb)).toEqual([]);
  });

  it("a start with the flag and no network neither reads the session nor opens storage", async () => {
    const { host, ls, calls, idb } = pendingSetup(offline);
    expect(await beginStart(host)).toEqual({ signedOut: "pending" });
    expect(calls()).toEqual(["POST /auth/logout"]);
    expect(ls.getItem("potem.pending_logout")).toBe("1");
    expect(await names(idb)).toEqual([]);
  });

  it("a start without the flag opens storage", async () => {
    const { host } = storageSetup();
    const begun = await beginStart(host);
    expect("opened" in begun && begun.opened?.offline).toBe(false);
  });

  it("the flag clears after an answered logout, and stays after one that got no answer", async () => {
    let answer: () => Response = offline;
    const { host, ls } = pendingSetup(() => answer());
    expect(await host.session.finishSignOut()).toBe(false);
    expect(ls.getItem("potem.pending_logout")).toBe("1");
    answer = () => new Response(null, { status: 204 });
    expect(await host.session.finishSignOut()).toBe(true);
    expect(ls.getItem("potem.pending_logout")).toBeNull();
    // Nothing pending: nothing to send.
    expect(await host.session.finishSignOut()).toBe(true);
  });

  for (const [label, answer] of [
    ["a 503", () => new Response(null, { status: 503 })],
    ["a 302", () => new Response(null, { status: 302, headers: { location: "https://access.example.com/" } })],
    ["an opaque redirect", () => Object.defineProperties(new Response(null), { type: { value: "opaqueredirect" }, status: { value: 0 } })],
    ["a 200 page that isn't the BFF's", () => new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } })],
    ["a 401 without signed_out", () => json({ error: "unauthorized" }, 401)],
    ["a 403", () => new Response(null, { status: 403 })],
  ] as const) {
    it(`${label} from the logout keeps the sign-out pending`, async () => {
      const { host, ls } = pendingSetup(answer as () => Response);
      expect(await host.session.finishSignOut()).toBe(false);
      expect(ls.getItem("potem.pending_logout")).toBe("1");
      expect(await beginStart(host)).toEqual({ signedOut: "pending" });
    });
  }

  it("the BFF's 204 and a 401 signed_out clear the pending sign-out, and the POST doesn't follow redirects", async () => {
    for (const answer of [() => new Response(null, { status: 204 }), () => json({ error: "signed_out" }, 401)]) {
      const { host, ls, fake } = pendingSetup(answer);
      expect(await host.session.finishSignOut()).toBe(true);
      expect(ls.getItem("potem.pending_logout")).toBeNull();
      expect((fake.fetch.mock.calls[0]![1] as RequestInit).redirect).toBe("manual");
    }
  });

  it("the online event retries a pending sign-out, and tells the page", async () => {
    let answer: () => Response = offline;
    const { host, ls, fake, calls } = pendingSetup(() => answer());
    const heard = vi.fn();
    host.session.onSignOutPending(heard);
    answer = () => new Response(null, { status: 204 });
    for (const fn of fake.listeners.get("online") ?? []) fn(new Event("online"));
    await eventually(async () => ls.getItem("potem.pending_logout") === null);
    expect(calls()).toEqual(["POST /auth/logout"]);
    expect(heard).toHaveBeenCalled();
    // Nothing pending: a later online event sends nothing.
    for (const fn of fake.listeners.get("online") ?? []) fn(new Event("online"));
    await new Promise((r) => setTimeout(r, 10));
    expect(calls()).toEqual(["POST /auth/logout"]);
  });

  it("an explicit sign-out also deletes the other potem- databases, and nothing else", async () => {
    const { host, idb } = storageSetup();
    await host.openStorage();
    for (const name of ["potem-old-server", "potem-dev", "other-app", "potem-", "potem-bad_name"]) {
      await new Promise<void>((resolve, reject) => {
        const r = idb.open(name);
        r.onsuccess = () => {
          r.result.close();
          resolve();
        };
        r.onerror = () => reject(r.error);
      });
    }
    await host.session.signOut();
    await eventually(async () => !(await names(idb)).includes("potem-old-server"));
    expect((await names(idb)).sort()).toEqual(["other-app", "potem-", "potem-bad_name"]);
  });

  it("after an expiry, Sign out deletes the database and forgets the server id", async () => {
    const { host, fake, idb, ls, setSession } = storageSetup();
    await host.openStorage();
    setSession(() => json({ signed_in: false }));
    expect(await host.session.ensureFresh()).toBe(false);
    expect(host.session.signOutReason).toBe("expired");
    await host.session.discardSaved();
    expect(await names(idb)).toEqual([]);
    expect(ls.getItem("potem.server_id")).toBeNull();
    expect(ls.getItem("potem.pending_logout")).toBeNull();
    expect(fake.fetch.mock.calls.map((c) => `${(c[1] as RequestInit | undefined)?.method ?? "GET"} ${String(c[0])}`)).toContain("POST /auth/logout");
  });

  it("after an expiry, Sign out deletes the database without waiting for the logout request", async () => {
    const { host, idb, ls, setSession } = storageSetup({ logout: () => new Promise<Response>(() => {}) });
    await host.openStorage();
    setSession(() => json({ signed_in: false }));
    await host.session.ensureFresh();
    void host.session.discardSaved();
    await eventually(async () => (await names(idb)).length === 0);
    expect(ls.getItem("potem.server_id")).toBeNull();
    // Still pending: the server hasn't confirmed, and a closed tab mustn't lose that.
    expect(ls.getItem("potem.pending_logout")).toBe("1");
  });

  it("after an expiry, Sign out deletes the database even when the server can't be reached", async () => {
    const { host, idb, ls, setSession } = storageSetup({
      logout: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    await host.openStorage();
    setSession(() => json({ signed_in: false }));
    await host.session.ensureFresh();
    await host.session.discardSaved();
    expect(await names(idb)).toEqual([]);
    expect(ls.getItem("potem.server_id")).toBeNull();
    expect(ls.getItem("potem.pending_logout")).toBe("1");
    expect(host.session.signOutPending).toBe(true);
  });

  it("close() waits for a sign-out in flight, which then deletes the database", async () => {
    let answerLogout = (_r: Response) => {};
    const logout = new Promise<Response>((r) => (answerLogout = r));
    const { host, idb, ls } = storageSetup({ logout: () => logout as unknown as Response });
    const opened = await host.openStorage();
    const signingOut = host.session.signOut();
    let closed = false;
    const closing = opened.close().then(() => (closed = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(closed).toBe(false);
    answerLogout(new Response(null, { status: 204 }));
    await signingOut;
    await closing;
    // Deleted by the sign-out before close() resolved, not left for the next tab to open.
    expect(await names(idb)).toEqual([]);
    expect(ls.getItem("potem.server_id")).toBeNull();
  });

  it("close() keeps the database and the server id for the next tab", async () => {
    const { host, idb, ls } = storageSetup();
    const opened = await host.openStorage();
    await opened.close();
    await expect(opened.storage.load()).rejects.toThrow();
    expect(await names(idb)).toEqual(["potem-srv-w"]);
    expect(ls.getItem("potem.server_id")).toBe("srv-w");
  });

  it("a sign-out another tab announces after close() leaves the database alone", async () => {
    const { host, idb } = storageSetup();
    const opened = await host.openStorage();
    await opened.close();
    const otherTab = new BroadcastChannel("potem-session");
    otherTab.postMessage({ type: "signed_out", reason: "signed_out" });
    await eventually(async () => host.session.signOutReason === "signed_out");
    otherTab.close();
    await new Promise((r) => setTimeout(r, 20));
    expect(await names(idb)).toEqual(["potem-srv-w"]);
  });

  it("an expired session keeps the database and the server id", async () => {
    const { host, idb, ls, setSession } = storageSetup();
    await host.openStorage();
    setSession(() => json({ signed_in: false }));
    expect(await host.session.ensureFresh()).toBe(false);
    expect(host.session.signOutReason).toBe("expired");
    await new Promise((r) => setTimeout(r, 20));
    expect(await names(idb)).toEqual(["potem-srv-w"]);
    expect(ls.getItem("potem.server_id")).toBe("srv-w");
  });

  it("saves the session's deadlines to storage while the app watches it", async () => {
    const { host } = storageSetup();
    const opened = await host.openStorage();
    const stop = host.session.watch();
    const saved = JSON.parse((await opened.storage.meta("deadlines")) ?? "null") as { endsAt: number; idleEnd: number; idleMs: number };
    expect(saved.idleMs).toBe(60 * 60_000);
    expect(saved.idleEnd).toBeGreaterThan(Date.now());
    stop();
  });

  it("an offline open starts from the saved deadlines, and activity moves the saved idle end", async () => {
    const first = storageSetup();
    const opened1 = await first.host.openStorage();
    const idleMs = 60 * 60_000;
    const lastActivity = Date.now() - 20 * 60_000;
    await opened1.storage.setMeta("deadlines", JSON.stringify({ endsAt: Date.now() + 3600_000, idleEnd: lastActivity + idleMs, idleMs }));
    const { host, fake } = setup({
      localStorage: () => first.ls,
      indexedDB: () => first.idb,
      answer: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    const opened = await host.openStorage();
    expect(opened.offline).toBe(true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const stop = host.session.watch();
    const read = async () => (JSON.parse((await opened.storage.meta("deadlines")) ?? "null") as { idleEnd: number }).idleEnd;
    expect(await read()).toBeLessThan(Date.now() + idleMs - 15 * 60_000); // not yet moved by this page
    for (const fn of fake.listeners.get("pointerdown") ?? []) fn(new Event("pointerdown"));
    await eventually(async () => (await read()) >= Date.now() + idleMs - 1000);
    stop();
  });

  it("a start whose saved deadlines passed but whose session answers signed in is not lapsed, and its outbox is re-keyed", async () => {
    const first = storageSetup();
    const opened1 = await first.host.openStorage();
    const mutation = { id: "m1", at: "2026-11-29T09:00:00.000Z", op: "task.update", sid: "t1", fields: { title: "Kept" } } as never;
    await opened1.storage.commit({ rows: [{ kind: "list", id: "l1", seq: 1, deleted: false, data: { name: "L" } } as never], cursor: "c1", complete: true, putMutations: [{ mutation, state: "unsent" }] });
    const past = Date.now() - 1000;
    await opened1.storage.setMeta("deadlines", JSON.stringify({ endsAt: past, idleEnd: past, idleMs: 60_000 }));

    // The next page: the person signed in again, so the session carries a new data_key.
    const NEW_KEY = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";
    const { host } = setup({
      localStorage: () => first.ls,
      indexedDB: () => first.idb,
      answer: (url) => {
        const now = Math.floor(Date.now() / 1000);
        if (url === "/bff/session") return json({ signed_in: true, expires_at: now + 3600, idle_minutes: 60, refresh_at: now + 1800, now, data_key: NEW_KEY });
        if (url === "/bff/api/sync/info") return json({ server_id: "srv-w", timezone: "UTC", capabilities: {} });
        return json({});
      },
    });
    const opened = await host.openStorage();
    expect(opened.offline).toBe(true);
    const start = await readSavedStart(opened, Date.now());
    expect(start.lapsed).toBe(false);
    expect(start.saved).toBeUndefined();
    expect(start.outbox?.map((m) => m.mutation.id)).toEqual(["m1"]);
    expect(host.session.signOutReason).toBeNull();
    expect(await opened.keyCheck).toEqual({ status: "rekeyed" });
    // Readable under the new key, without the rows or the earlier sign-in's deadlines.
    const stored = await opened.storage.load();
    expect(stored.outbox.map((m) => m.mutation.id)).toEqual(["m1"]);
    expect(stored.rows).toEqual([]);
    expect(await opened.storage.meta("deadlines")).toBeNull();
  });

  it("expire() ends the session as expired without telling the other tabs", async () => {
    const { host } = setup();
    const heard: unknown[] = [];
    const other = new BroadcastChannel("potem-session");
    other.addEventListener("message", (e) => heard.push(e.data));
    host.session.expire();
    await new Promise((r) => setTimeout(r, 30));
    other.close();
    expect(host.session.signOutReason).toBe("expired");
    expect(heard).toEqual([]);
  });

  it("rejects when /bff/session can't be reached and nothing is stored", async () => {
    const { host } = storageSetup({
      session: () => {
        throw new TypeError("Failed to fetch");
      },
    });
    await expect(host.openStorage()).rejects.toThrow();
  });

  it("rejects when IndexedDB is unavailable", async () => {
    const { host } = setup({ localStorage: () => memoryStorage(), indexedDB: () => undefined as unknown as IDBFactory });
    await expect(host.openStorage()).rejects.toThrow();
  });
});
