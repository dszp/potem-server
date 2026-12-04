import { createScheduledController, env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { STATE_META } from "@potem/adapters/ninety/ids";
import { DEFAULT_SETTINGS } from "@potem/adapters/ninety/settings";
import worker from "../src/worker";
import { DoAdapterStore, type AdapterEnv } from "../src/state-do";

const e = env as unknown as AdapterEnv;
const CREDENTIAL = "pad_made-up-credential-not-real-0001";
// The global Exports type comes from the server's generated types, which know none of this Worker's entrypoints.
const relay = (exports as unknown as Record<string, Fetcher>).NinetyRelay;

const object = () => e.NINETY_STATE.get(e.NINETY_STATE.idFromName("ninety"));
const inside = <T>(fn: (s: DoAdapterStore) => T | Promise<T>) =>
  runInDurableObject(object(), (_i, state) => fn(new DoAdapterStore(state.storage.sql, e.ADAPTER_SEAL_KEY)));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const put = (signal?: AbortSignal) =>
  relay.fetch(
    new Request("https://adapter.internal/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rev: 0, values: { ...DEFAULT_SETTINGS, poll_minutes: 15 } }),
      signal,
    }),
  );

beforeEach(async () => {
  await e.SERVER.fetch("https://stand-in.internal/__reset");
  await e.SERVER.fetch("https://stand-in.internal/__delay?ms=0");
  await inside((s) => s.wipe());
});

describe("the relay entrypoint", () => {
  it("serves the settings form", async () => {
    const res = await relay.fetch("https://adapter.internal/settings");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rev: number; public_key: string };
    expect(body.rev).toBe(0);
    expect(body.public_key).toMatch(/^[A-Za-z0-9_-]{87}$/);
  });

  it("forgets everything it stores when the server relays /forget, and calls no one", async () => {
    await inside(async (s) => {
      await s.putSecret("token", "tok-made-up");
      await s.putSecret("credential", CREDENTIAL);
      await s.putMeta(STATE_META, "active");
    });
    const res = await relay.fetch(new Request("https://adapter.internal/forget", { method: "POST" }));
    expect(res.status).toBe(200);
    expect(await inside((s) => Promise.all([s.getSecret("token"), s.getSecret("credential"), s.getMeta(STATE_META)]))).toEqual([null, null, null]);
    // GET is not a forget.
    expect((await relay.fetch("https://adapter.internal/forget")).status).toBe(404);
  });

  it("answers 404 to a path it doesn't route", async () => {
    expect((await relay.fetch("https://adapter.internal/nope")).status).toBe(404);
  });
});

// M1 (plan carries): does the server's abort reach `req.signal` in handler.ts?
// Through a service binding and then the Durable Object, it does when the
// Worker sets enable_request_signal (wrangler.example.jsonc).
describe("an owner's request the server gave up on", () => {
  async function holdTheAdapter(ms: number) {
    // A tick in error reports itself to the server; the stand-in holds the answer.
    await inside(async (s) => {
      await s.putMeta(STATE_META, "error");
      await s.putSecret("credential", CREDENTIAL);
    });
    await e.SERVER.fetch(`https://stand-in.internal/__delay?ms=${ms}`);
    return worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: "* * * * *" }), e);
  }

  it("an unaborted save waits for the tick and then runs (control)", async () => {
    const tick = holdTheAdapter(400);
    await sleep(50);
    const res = await put();
    await tick;
    expect(res.status).toBe(200);
    expect(((await res.json()) as { rev: number }).rev).toBe(1);
    expect((await inside((s) => s.getSettings())).rev).toBe(1);
  });

  it("an aborted waiter never runs", async () => {
    const tick = holdTheAdapter(400);
    await sleep(50);
    const ac = new AbortController();
    const waiting = put(ac.signal).then(() => "answered", (err: Error) => err.name);
    await sleep(100);
    ac.abort();
    expect(await waiting).toBe("AbortError");
    await tick;
    // Give a (wrongly) released waiter time to run before looking.
    await sleep(100);
    expect((await inside((s) => s.getSettings())).rev).toBe(0);
  });
});

describe("a relay failure", () => {
  it("answers a generic 500 and logs only the error's name", async () => {
    // Stored settings that aren't JSON make the form's read throw an error
    // whose text can echo the stored value; it must go nowhere. (A secret
    // that doesn't open is no longer such a failure: the form names it,
    // `secrets_unreadable`.)
    await runInDurableObject(object(), async (_i, state) => {
      new DoAdapterStore(state.storage.sql, e.ADAPTER_SEAL_KEY); // makes the tables
      state.storage.sql.exec("INSERT INTO settings (id, json, rev) VALUES (1, 'made-up-not-a-real-seal{', 1)");
    });
    const info = vi.spyOn(console, "info");
    const res = await relay.fetch("https://adapter.internal/settings");
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "relay_failed" });
    const logged = info.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain('"event":"relay_failed"');
    expect(logged).not.toMatch(/Unexpected token|made-up-not-a-real-seal/);
    info.mockRestore();
  });
});
