// The Ninety adapter inside the Node process (hosts/node/adapter-host.ts):
// started only when ADAPTERS names it, reached by the server's relay in
// process, calling Potem through the adapter door and never the network.
import { DEFAULT_BUDGET } from "@potem/adapters/ninety/budget";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callAdapter } from "@potem/core/api/adapters";
import type { NinetyAdapter } from "@potem/adapters/ninety/handler";
import type { AdapterDeps } from "@potem/adapters/ninety/ports";
import { startAdapterHost, type AdapterHost, type AdapterHostOptions } from "../src/hosts/node/adapter-host";
import { dailyDatabaseBackup } from "../src/hosts/node/db-backup";
import { stateStore } from "../src/hosts/node/state-store";
import { MissingConfigError, InvalidConfigError, checkAdapterSealKey, prepareNodeEnv } from "../src/hosts/node/env";
import { createHandler } from "../src/hosts/node/http";
import { openDatabase } from "../src/hosts/node/sqlite-db";

const ORIGIN = "https://srv.test";
const SEAL_KEY = "test-seal-key-not-real-0123456789abcdef";
const LINK = "^https://app\\.ninety\\.io/company/[0-9a-f]{24}/(todos|rocks)/[0-9a-f]{24}$";
const ADAPTERS = JSON.stringify([{ id: "ninety", name: "Ninety.io", icon: "ninety", link_pattern: LINK }]);
const BASE = {
  TIMEZONE: "UTC",
  OWNER_EMAIL: "owner@example.com",
  MS_TENANT_ID: "test-tenant",
  MS_CLIENT_ID: "test-client",
  MS_CLIENT_SECRET: "test-secret",
  SYNC_SOURCE: "standalone",
};

let dir: string;
const hosts: AdapterHost[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "adapter-host-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  for (const h of hosts.splice(0)) await h.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function world(vars: Record<string, string | undefined> = { ADAPTERS, ADAPTER_SEAL_KEY: SEAL_KEY }, over: Partial<AdapterHostOptions> = {}) {
  const db = openDatabase(":memory:");
  const built = await prepareNodeEnv(db, { ...BASE, ...vars });
  const handler = createHandler(built.env, { publicOrigin: ORIGIN });
  const host = startAdapterHost({
    vars: { ...BASE, ...vars },
    serverDbPath: join(dir, "mstodo.sqlite"),
    adapterApi: handler.adapterApi,
    register: built.registerAdapter,
    ...over,
  });
  if (host) hosts.push(host);
  return { ...built, handler, host };
}

describe("adapter host", () => {
  it("no ADAPTERS, no adapter started", async () => {
    const w = await world({});
    expect(w.host).toBeNull();
    expect(() => statSync(join(dir, "mstodo-adapter-ninety.db"))).toThrow();
    // Nothing registered: the relay's transport can't reach it.
    await expect(w.env.adapterTransport!("ninety", new Request("https://adapter.internal/settings"))).rejects.toThrow();
  });

  it("ADAPTERS without ADAPTER_SEAL_KEY refuses to start, naming the variable", () => {
    const err = (() => {
      try {
        checkAdapterSealKey({ ...BASE, ADAPTERS });
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(MissingConfigError);
    expect((err as MissingConfigError).missing).toEqual(["ADAPTER_SEAL_KEY"]);
  });

  it("a short ADAPTER_SEAL_KEY is refused too, without echoing it", () => {
    let err: unknown;
    try {
      checkAdapterSealKey({ ...BASE, ADAPTERS, ADAPTER_SEAL_KEY: "short" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(InvalidConfigError);
    expect((err as InvalidConfigError).key).toBe("ADAPTER_SEAL_KEY");
    expect((err as Error).message).not.toContain("short");
  });

  it("no ADAPTERS, an empty list or an unparseable value needs no seal key", () => {
    for (const ADAPTERS of [undefined, "", "[]", "not json"]) expect(() => checkAdapterSealKey({ ...BASE, ADAPTERS })).not.toThrow();
    expect(() => checkAdapterSealKey({ ...BASE, ADAPTERS, ADAPTER_SEAL_KEY: SEAL_KEY })).not.toThrow();
  });

  it("the in-process PotemApi reaches the adapter entry with the credential, and no socket", async () => {
    const fetchSpy = vi.fn(async () => new Response("no", { status: 500 }));
    vi.stubGlobal("fetch", fetchSpy);
    let deps!: AdapterDeps;
    const w = await world(undefined, {
      createAdapter: (d) => {
        deps = d;
        return { relay: async () => new Response(null, { status: 204 }), tick: async () => {} } satisfies NinetyAdapter;
      },
    });
    const minted = await w.core.mintAdapterCredential("ninety");
    await w.core.commitAdapterCredential("ninety", minted.pendingHash);
    const self = await deps.potem(minted.token).info();
    expect(self).toBeDefined();
    // A credential the server doesn't know is refused by the same door.
    await expect(deps.potem("pad_not-a-real-credential").info()).rejects.toBeInstanceOf(Error);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("passes a larger call budget than the free-plan default, and the client's request hook", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    let deps!: AdapterDeps;
    await world(undefined, {
      createAdapter: (d) => {
        deps = d;
        return { relay: async () => new Response(null, { status: 204 }), tick: async () => {} } satisfies NinetyAdapter;
      },
    });
    expect(deps.budget).toBeDefined();
    expect(deps.budget!.potem).toBeGreaterThan(DEFAULT_BUDGET.potem);
    expect(deps.budget!.ninety).toBeGreaterThan(DEFAULT_BUDGET.ninety);
    // The hook reaches the real client: a throw from it ends the request before fetch.
    const client = deps.ninety("tok", { beforeRequest: () => { throw new Error("budget"); } });
    await expect(client.teams()).rejects.toThrow("budget");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("the public handler refuses the same credential", async () => {
    const w = await world();
    const minted = await w.core.mintAdapterCredential("ninety");
    await w.core.commitAdapterCredential("ninety", minted.pendingHash);
    const door = await w.handler.adapterApi(new Request(`${ORIGIN}/api/v1/adapter/self`, { headers: { authorization: `Bearer ${minted.token}` } }));
    expect(door.status).toBe(200);
    const pub = await w.handler.fetch(new Request(`${ORIGIN}/api/v1/adapter/self`, { headers: { authorization: `Bearer ${minted.token}` } }));
    expect(pub.status).toBe(401);
    const pubSync = await w.handler.fetch(new Request(`${ORIGIN}/api/v1/sync/changes`, { headers: { authorization: `Bearer ${minted.token}` } }));
    expect(pubSync.status).toBe(401);
  });

  it("the relay reaches the adapter in process", async () => {
    const w = await world();
    const answer = await callAdapter(w.env.adapterTransport, "ninety", new Request("https://adapter.internal/settings", { headers: { "x-potem-request-id": "r1" } }));
    expect(answer.kind).toBe("answer");
    if (answer.kind === "answer") {
      expect(answer.status).toBe(200);
      expect(answer.body).toMatchObject({ rev: 0 });
    }
  });

  it("the timer ticks every 60 s, not on the 15-minute heartbeat, and stops with the host", async () => {
    vi.useFakeTimers();
    const ticks: Date[] = [];
    const w = await world(undefined, { createAdapter: () => ({ relay: async () => new Response(null, { status: 204 }), tick: async (n) => void ticks.push(n) }) });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(ticks).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(ticks).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ticks).toHaveLength(3);
    await w.host!.stop();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(ticks).toHaveLength(3);
  });

  it("a tick still running is not stacked, and a failing tick logs only its name", async () => {
    vi.useFakeTimers();
    const info = vi.spyOn(console, "warn");
    let calls = 0;
    let release!: () => void;
    const w = await world(undefined, {
      createAdapter: () => ({
        relay: async () => new Response(null, { status: 204 }),
        tick: () => {
          calls++;
          if (calls === 1) return new Promise<void>((r) => (release = r));
          const e = new TypeError("secret-token-in-message");
          return Promise.reject(e);
        },
      }),
    });
    await vi.advanceTimersByTimeAsync(180_000);
    expect(calls).toBe(1);
    release();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(2);
    await w.host!.stop();
    const logged = info.mock.calls.map((c) => JSON.stringify(c)).join("\n");
    expect(logged).toContain("TypeError");
    expect(logged).not.toContain("secret-token-in-message");
  });

  it("the adapter DB is created 0600, beside the server's DB by default", async () => {
    await world();
    const st = statSync(join(dir, "mstodo-adapter-ninety.db"));
    expect(st.mode & 0o777).toBe(0o600);
  });

  it("ADAPTER_DB moves the file", async () => {
    await world({ ADAPTERS, ADAPTER_SEAL_KEY: SEAL_KEY, ADAPTER_DB: join(dir, "elsewhere.db") });
    expect(statSync(join(dir, "elsewhere.db")).mode & 0o777).toBe(0o600);
    expect(() => statSync(join(dir, "mstodo-adapter-ninety.db"))).toThrow();
  });

  it("a seal key refused by the store is named ADAPTER_SEAL_KEY, and an unopenable file ADAPTER_DB", async () => {
    const db = openDatabase(":memory:");
    const built = await prepareNodeEnv(db, { ...BASE, ADAPTERS });
    const base = { serverDbPath: join(dir, "mstodo.sqlite"), adapterApi: async () => new Response(), register: built.registerAdapter };
    let err: unknown;
    try {
      startAdapterHost({ ...base, vars: { ...BASE, ADAPTERS, ADAPTER_SEAL_KEY: "short" } });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(InvalidConfigError);
    expect((err as InvalidConfigError).key).toBe("ADAPTER_SEAL_KEY");
    try {
      startAdapterHost({ ...base, vars: { ...BASE, ADAPTERS, ADAPTER_SEAL_KEY: SEAL_KEY, ADAPTER_DB: join(dir, "no", "such", "dir.db") } });
    } catch (e) {
      err = e;
    }
    expect((err as InvalidConfigError).key).toBe("ADAPTER_DB");
  });

  it("stop() with a tick in flight: Ninety requests abort, no call reaches the server, the DB closes after the tick", async () => {
    let gate!: () => void;
    const held = new Promise<void>((r) => (gate = r));
    const fetchSignals: AbortSignal[] = [];
    vi.stubGlobal("fetch", (_url: unknown, init?: RequestInit) => {
      fetchSignals.push(init!.signal!);
      return new Promise<Response>((_res, rej) => init!.signal!.addEventListener("abort", () => rej(new Error("aborted"))));
    });
    const apiCalls: string[] = [];
    const events: string[] = [];
    vi.useFakeTimers();
    const w = await world(undefined, {
      adapterApi: async (req) => {
        apiCalls.push(new URL(req.url).pathname);
        return new Response("{}", { status: 200 });
      },
      createAdapter: (d) => ({
        relay: async () => new Response(null, { status: 204 }),
        tick: async () => {
          const ninety = d.ninety("tok").users().catch(() => events.push("ninety aborted"));
          await held;
          await ninety;
          await d.potem("pad_x").info().catch(() => events.push("potem refused"));
          // The adapter's database is still open while the tick settles.
          await d.store.getMeta("k");
          events.push("tick settled");
        },
      }),
    });
    await vi.advanceTimersByTimeAsync(60_000);
    const before = apiCalls.length;
    const stopped = w.host!.stop().then(() => events.push("stopped"));
    gate();
    await stopped;
    expect(events).toEqual(["ninety aborted", "potem refused", "tick settled", "stopped"]);
    expect(apiCalls.length).toBe(before);
    expect(fetchSignals[0].aborted).toBe(true);
    expect(() => w.host!.db.prepare("SELECT 1").get()).toThrow();
  });

  it("quiesce() ends the ticks but keeps the database open for requests still in flight; close() closes it", async () => {
    vi.useFakeTimers();
    const ticks: Date[] = [];
    const w = await world(undefined, {
      createAdapter: (d) => ({
        // An owner's action that is still running when shutdown begins reads the store.
        relay: async () => {
          await d.store.getMeta("k");
          return new Response(null, { status: 204 });
        },
        tick: async (now) => void ticks.push(now),
      }),
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ticks).toHaveLength(1);
    await w.host!.quiesce();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(ticks).toHaveLength(1);
    expect(() => w.host!.db.prepare("SELECT 1").get()).not.toThrow();
    const r = await w.handler.adapterApi(new Request(`${ORIGIN}/api/v1/adapter/self`));
    expect(r).toBeDefined();
    await w.host!.close();
    expect(() => w.host!.db.prepare("SELECT 1").get()).toThrow();
    // Closing again, or stopping afterwards, is harmless.
    await w.host!.close();
    await w.host!.stop();
  });

  it("the adapter database is copied by the daily backup beside the server's, under its own name and clock", async () => {
    const w = await world();
    const bdir = join(dir, "backups");
    const state = stateStore(openDatabase(":memory:"));
    const now = () => Date.UTC(2026, 11, 3, 3, 4, 5);
    await w.host!.db.exec("INSERT INTO meta (k, v) VALUES ('probe', '1')");
    await dailyDatabaseBackup({ db: w.host!.db, dbPath: w.host!.dbPath, dir: bdir, keep: 2, state, stateKey: "backup:adapter_last_ms", now })();
    const files = readdirSync(bdir);
    expect(files).toEqual(["mstodo-adapter-ninety-20261203T030405Z.sqlite"]);
    expect(statSync(join(bdir, files[0])).mode & 0o777).toBe(0o600);
    // The server's own copy keeps its clock: another call under its key isn't skipped.
    await dailyDatabaseBackup({ db: openDatabase(":memory:"), dbPath: join(dir, "mstodo.sqlite"), dir: bdir, keep: 2, state, now })();
    expect(readdirSync(bdir).sort()).toEqual(["mstodo-20261203T030405Z.sqlite", "mstodo-adapter-ninety-20261203T030405Z.sqlite"]);
  });

  it("M1: the server's relay deadline aborts the signal the adapter gets", async () => {
    let seen: AbortSignal | undefined;
    const w = await world(undefined, {
      createAdapter: () => ({
        relay: (req) => {
          seen = req.signal;
          return new Promise<Response>(() => {});
        },
        tick: async () => {},
      }),
    });
    const answer = await callAdapter(w.env.adapterTransport, "ninety", new Request("https://adapter.internal/settings"), 30);
    expect(answer.kind).toBe("failed");
    expect(seen).toBeDefined();
    expect(seen!.aborted).toBe(true);
  });

  it("M4: a relay that throws answers a fixed 500 and logs only the error's name", async () => {
    const warn = vi.spyOn(console, "warn");
    const w = await world(undefined, {
      createAdapter: () => ({
        relay: async () => {
          throw new RangeError("pad_leaky-secret-in-message");
        },
        tick: async () => {},
      }),
    });
    const res = await w.env.adapterTransport!("ninety", new Request("https://adapter.internal/settings"));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "relay_failed" });
    const logged = warn.mock.calls.map((c) => JSON.stringify(c)).join("\n");
    expect(logged).toContain("RangeError");
    expect(logged).not.toContain("pad_leaky-secret-in-message");
  });
});

describe("node host boundary", () => {
  const root = new URL("../src/hosts/node/", import.meta.url).pathname;
  it.each(["adapter-host.ts", "adapter-store.ts", "adapter-transport.ts"])("%s imports nothing from the Cloudflare host or its runtime", (f) => {
    const src = readFileSync(join(root, f), "utf8");
    const specs = [...src.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map((m) => m[1]);
    expect(specs.length).toBeGreaterThan(0);
    for (const s of specs) expect(s).not.toMatch(/(^|\/)cloudflare\/|^cloudflare:|^@cloudflare\/|^agents/);
  });
});
