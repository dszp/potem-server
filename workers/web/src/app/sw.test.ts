import { readFileSync } from "node:fs";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

// public/sw.js is a plain script, so it is loaded into a fake worker scope.
const SOURCE = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8");
const ORIGIN = "https://web.example.com";

type Listener = (e: any) => void;

/** An in-memory CacheStorage over the Request/Response of Node. */
function fakeCaches() {
  const stores = new Map<string, Map<string, Response>>();
  const key = (r: RequestInfo | URL) => new URL(typeof r === "string" ? r : r instanceof URL ? r.href : r.url, ORIGIN).pathname;
  const open = async (name: string) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const s = stores.get(name)!;
    return {
      put: async (r: RequestInfo | URL, res: Response) => void s.set(key(r), res),
      match: async (r: RequestInfo | URL) => s.get(key(r))?.clone(),
    };
  };
  return {
    stores,
    open,
    keys: async () => [...stores.keys()],
    delete: async (n: string) => stores.delete(n),
    match: async (r: RequestInfo | URL) => {
      for (const s of stores.values()) {
        const hit = s.get(key(r));
        if (hit) return hit.clone();
      }
      return undefined;
    },
  };
}

function load(network: (req: Request) => Promise<Response>) {
  const listeners = new Map<string, Listener>();
  const caches = fakeCaches();
  const calls: Request[] = [];
  const state = { skipped: 0, claimed: 0 };
  const scope = {
    addEventListener: (t: string, l: Listener) => void listeners.set(t, l),
    location: new URL(`${ORIGIN}/sw.js`),
    caches,
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, ORIGIN), init);
      calls.push(req);
      return network(req);
    },
    skipWaiting: async () => void state.skipped++,
    clients: { claim: async () => void state.claimed++ },
    Response,
    Request,
    URL,
    Promise,
    JSON,
  };
  (scope as Record<string, unknown>).self = scope;
  vm.runInNewContext(SOURCE, scope);
  // Runs an event the way the browser does: waitUntil/respondWith promises are awaited.
  async function dispatch(type: string, e: Record<string, unknown>): Promise<{ waited: Promise<unknown>[]; responded: Promise<Response> | null }> {
    const waited: Promise<unknown>[] = [];
    let responded: Promise<Response> | null = null;
    listeners.get(type)?.({
      ...e,
      waitUntil: (p: Promise<unknown>) => waited.push(p),
      respondWith: (p: Promise<Response>) => (responded = Promise.resolve(p)),
    });
    await Promise.all(waited);
    return { waited, responded };
  }
  const fetchEvent = (url: string, init: RequestInit & { mode?: RequestMode } = {}) =>
    dispatch("fetch", { request: new Request(new URL(url, ORIGIN), init) });
  return { scope, caches, calls, state, dispatch, fetchEvent, listeners };
}

const LIST = { files: ["/index.html", "/assets/app-abc.js", "/assets/app-abc.css", "/theme.js", "/icon-192.png", "/manifest.webmanifest"] };
const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });

function builtNetwork(over: Record<string, () => Response | Promise<Response>> = {}) {
  return async (req: Request) => {
    const { pathname } = new URL(req.url);
    if (over[pathname]) return over[pathname]!();
    if (pathname === "/sw-assets.json") return json(LIST);
    if (pathname === "/") return new Response("<!doctype html>shell", { headers: { "content-type": "text/html" } });
    return new Response(`body of ${pathname}`);
  };
}

/** The cache the install filled: one cache whose name starts with potem-shell-. */
const shellCache = (caches: ReturnType<typeof fakeCaches>) => {
  const names = [...caches.stores.keys()].filter((n) => n.startsWith("potem-shell-"));
  return { names, files: names.length ? caches.stores.get(names[0]!)! : new Map<string, Response>() };
};

describe("sw.js install", () => {
  it("caches every file listed in /sw-assets.json, the shell under /index.html", async () => {
    const sw = load(builtNetwork());
    await sw.dispatch("install", {});
    const { files } = shellCache(sw.caches);
    expect([...files.keys()].sort()).toEqual([...LIST.files].sort());
    expect(await files.get("/index.html")!.text()).toBe("<!doctype html>shell");
  });

  it("fetches the shell from / because the host redirects /index.html", async () => {
    const sw = load(builtNetwork());
    await sw.dispatch("install", {});
    const fetched = sw.calls.map((r) => new URL(r.url).pathname);
    expect(fetched).toContain("/");
    expect(fetched).not.toContain("/index.html");
  });

  it("does not skip waiting on its own", async () => {
    const sw = load(builtNetwork());
    await sw.dispatch("install", {});
    expect(sw.state.skipped).toBe(0);
  });

  it("fails the install, caching nothing usable, when a listed file is a redirect", async () => {
    const sw = load(builtNetwork({ "/theme.js": () => new Response(null, { status: 302, headers: { location: "/x" } }) }));
    const { waited } = await sw.dispatch("install", {}).catch((e) => ({ waited: [Promise.reject(e)], responded: null }));
    await expect(Promise.all(waited)).rejects.toBeDefined();
  });
});

describe("sw.js activate", () => {
  it("deletes other potem-shell caches, keeps the current one and unrelated ones", async () => {
    const sw = load(builtNetwork());
    await sw.caches.open("potem-shell-old");
    await sw.caches.open("someone-elses");
    await sw.dispatch("install", {});
    await sw.dispatch("activate", {});
    const names = [...sw.caches.stores.keys()];
    expect(names).not.toContain("potem-shell-old");
    expect(names).toContain("someone-elses");
    expect(shellCache(sw.caches).names).toHaveLength(1);
  });
});

describe("sw.js update", () => {
  it("skips waiting only on a skip_waiting message", async () => {
    const sw = load(builtNetwork());
    await sw.dispatch("message", { data: { type: "other" } });
    await sw.dispatch("message", { data: null });
    expect(sw.state.skipped).toBe(0);
    await sw.dispatch("message", { data: { type: "skip_waiting" } });
    expect(sw.state.skipped).toBe(1);
  });
});

describe("sw.js fetch", () => {
  const untouched = async (url: string, init?: RequestInit) => {
    const sw = load(builtNetwork());
    await sw.dispatch("install", {});
    const { responded } = await sw.fetchEvent(url, init);
    return responded;
  };

  it("does not handle /bff or /auth, navigations included", async () => {
    expect(await untouched("/bff/api/x")).toBeNull();
    expect(await untouched("/bff/session")).toBeNull();
    expect(await untouched("/auth/login")).toBeNull();
    expect(await untouched("/auth/callback?code=1", { headers: { accept: "text/html" } })).toBeNull();
  });

  it("does not handle writes or other origins", async () => {
    expect(await untouched("/assets/app-abc.js", { method: "POST", body: "x" })).toBeNull();
    expect(await untouched("https://elsewhere.example.net/assets/app-abc.js")).toBeNull();
  });

  it("leaves other same-origin requests to the network", async () => {
    expect(await untouched("/robots.txt")).toBeNull();
  });

  // Request(mode: "navigate") can't be constructed, so the event carries a stand-in.
  const navigate = async (sw: ReturnType<typeof load>, path: string) => {
    const base = new Request(new URL(path, ORIGIN));
    const request = new Proxy(base, { get: (t, p) => (p === "mode" ? "navigate" : (t as any)[p] instanceof Function ? (t as any)[p].bind(t) : (t as any)[p]) });
    return sw.dispatch("fetch", { request });
  };

  it("returns a navigation's 302 unchanged and does not cache it", async () => {
    const redirect = () => new Response(null, { status: 302, headers: { location: "/auth/login" } });
    const sw = load(builtNetwork({ "/some/page": redirect }));
    await sw.dispatch("install", {});
    const before = new Map(shellCache(sw.caches).files);
    const { responded } = await navigate(sw, "/some/page");
    const res = await responded!;
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/auth/login");
    expect(new Set(shellCache(sw.caches).files.keys())).toEqual(new Set(before.keys()));
    for (const s of sw.caches.stores.values()) expect(s.has("/some/page")).toBe(false);
  });

  it("answers a navigation from the network when it resolves, even with a server error", async () => {
    const sw = load(builtNetwork({ "/some/page": () => new Response("down", { status: 503 }) }));
    await sw.dispatch("install", {});
    const res = await (await navigate(sw, "/some/page")).responded!;
    expect(res.status).toBe(503);
  });

  it("serves the cached shell when a navigation's fetch rejects", async () => {
    let offline = false;
    const net = builtNetwork();
    const sw = load(async (r) => (offline ? Promise.reject(new TypeError("network")) : net(r)));
    await sw.dispatch("install", {});
    offline = true;
    const res = await (await navigate(sw, "/lists/inbox")).responded!;
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<!doctype html>shell");
  });

  it("serves a hashed asset from the cache without the network", async () => {
    const sw = load(builtNetwork());
    await sw.dispatch("install", {});
    const before = sw.calls.length;
    const { responded } = await sw.fetchEvent("/assets/app-abc.js");
    expect(await (await responded!).text()).toBe("body of /assets/app-abc.js");
    expect(sw.calls.length).toBe(before);
  });

  it("fetches and stores an uncached hashed asset", async () => {
    const sw = load(builtNetwork());
    await sw.dispatch("install", {});
    const { responded } = await sw.fetchEvent("/assets/lazy-999.js");
    expect(await (await responded!).text()).toBe("body of /assets/lazy-999.js");
    expect(shellCache(sw.caches).files.has("/assets/lazy-999.js")).toBe(true);
  });

  it("passes an asset redirect or error through unstored", async () => {
    const sw = load(
      builtNetwork({
        "/assets/moved.js": () => new Response(null, { status: 301, headers: { location: "/assets/x.js" } }),
        "/assets/missing.js": () => new Response("no", { status: 404 }),
      }),
    );
    await sw.dispatch("install", {});
    const a = await (await sw.fetchEvent("/assets/moved.js")).responded!;
    const b = await (await sw.fetchEvent("/assets/missing.js")).responded!;
    expect([a.status, b.status]).toEqual([301, 404]);
    const files = shellCache(sw.caches).files;
    expect(files.has("/assets/moved.js")).toBe(false);
    expect(files.has("/assets/missing.js")).toBe(false);
  });

  it("serves a hashed asset's HTML fallback without storing it as the asset", async () => {
    const sw = load(builtNetwork({ "/assets/gone-1.js": () => new Response("<!doctype html>", { headers: { "content-type": "text/html; charset=utf-8" } }) }));
    await sw.dispatch("install", {});
    const res = await (await sw.fetchEvent("/assets/gone-1.js")).responded!;
    expect(await res.text()).toBe("<!doctype html>");
    expect(shellCache(sw.caches).files.has("/assets/gone-1.js")).toBe(false);
  });

  it("passes an opaque redirect through unstored, for an asset", async () => {
    const opaque = () => Object.defineProperties(new Response(null), { type: { value: "opaqueredirect" }, status: { value: 0 } });
    const sw = load(builtNetwork({ "/assets/o.js": opaque }));
    await sw.dispatch("install", {});
    const res = await (await sw.fetchEvent("/assets/o.js")).responded!;
    expect(res.type).toBe("opaqueredirect");
    expect(shellCache(sw.caches).files.has("/assets/o.js")).toBe(false);
  });

  it("passes an opaque redirect through unchanged, for a navigation", async () => {
    const opaque = Object.defineProperties(new Response(null), { type: { value: "opaqueredirect" }, status: { value: 0 } });
    const sw = load(builtNetwork({ "/some/page": () => opaque }));
    await sw.dispatch("install", {});
    const request = new Proxy(new Request(new URL("/some/page", ORIGIN)), { get: (t, p) => (p === "mode" ? "navigate" : (t as any)[p] instanceof Function ? (t as any)[p].bind(t) : (t as any)[p]) });
    const { responded } = await sw.dispatch("fetch", { request });
    expect(await responded!).toBe(opaque);
    for (const s of sw.caches.stores.values()) expect(s.has("/some/page")).toBe(false);
  });
});

describe("sw.js shell files", () => {
  // The build's list (vite.config.ts) and the worker's own must name the same files.
  const listIn = (source: string, name: string): string[] => {
    const m = new RegExp(`${name} = (?:new Set\\()?(\\[[^\\]]*\\])`).exec(source);
    if (!m) throw new Error(`${name} not found`);
    return JSON.parse(m[1]) as string[];
  };
  const SHELL_FILES = listIn(readFileSync(new URL("../../vite.config.ts", import.meta.url), "utf8"), "PUBLIC_SHELL_FILES");

  it("serves each from the cache when the network rejects, so an offline start keeps the saved theme", async () => {
    let offline = false;
    const net = builtNetwork();
    const sw = load(async (r) => (offline ? Promise.reject(new TypeError("network")) : net(r)));
    await sw.dispatch("install", {});
    offline = true;
    for (const f of ["/theme.js", "/icon-192.png", "/manifest.webmanifest"]) {
      const { responded } = await sw.fetchEvent(f);
      expect(responded, f).not.toBeNull();
      expect(await (await responded!).text(), f).toBe(`body of ${f}`);
    }
  });

  it("prefers the network when it answers, passing the response through unchanged", async () => {
    const sw = load(builtNetwork({ "/theme.js": () => new Response("fresh", { status: 200 }) }));
    await sw.dispatch("install", {});
    const res = await (await sw.fetchEvent("/theme.js")).responded!;
    expect(await res.text()).toBe("fresh");
  });

  it("passes a network error status through rather than the cached copy", async () => {
    const sw = load(builtNetwork());
    await sw.dispatch("install", {});
    const sw2 = load(builtNetwork({ "/theme.js": () => new Response("no", { status: 503 }) }));
    await sw2.dispatch("install", {}).catch(() => {});
    sw2.caches.stores.set("potem-shell-__ASSET_HASH__", sw.caches.stores.get("potem-shell-__ASSET_HASH__")!);
    const res = await (await sw2.fetchEvent("/theme.js")).responded!;
    expect(res.status).toBe(503);
  });

  it("names every shell file the build adds beside the bundle, and no other", () => {
    expect(SHELL_FILES).toContain("/icon-maskable-512.png");
    expect([...listIn(SOURCE, "PUBLIC_FILES")].sort()).toEqual([...SHELL_FILES].sort());
  });

  it("rethrows when the network rejects and nothing is cached", async () => {
    const sw = load(async () => Promise.reject(new TypeError("network")));
    const { responded } = await sw.fetchEvent("/icon-512.png");
    await expect(responded!).rejects.toBeInstanceOf(TypeError);
  });
});

