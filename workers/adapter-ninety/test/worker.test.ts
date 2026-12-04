import { createScheduledController, env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { STATE_META } from "@potem/adapters/ninety/ids";
import worker, * as entry from "../src/worker";
import { DoAdapterStore, type AdapterEnv } from "../src/state-do";

const e = env as unknown as AdapterEnv;
const CREDENTIAL = "pad_made-up-credential-not-real-0001";

const object = () => e.NINETY_STATE.get(e.NINETY_STATE.idFromName("ninety"));
const inside = <T>(fn: (s: DoAdapterStore) => T | Promise<T>) =>
  runInDurableObject(object(), (_i, state) => fn(new DoAdapterStore(state.storage.sql, e.ADAPTER_SEAL_KEY)));
const sent = async () => (await (await e.SERVER.fetch("https://stand-in.internal/__log")).json()) as { method: string; path: string; authorization: string | null; body: string }[];

beforeEach(async () => {
  await e.SERVER.fetch("https://stand-in.internal/__reset");
  await inside((s) => s.wipe());
});

describe("the adapter Worker's exports", () => {
  it("the default export has no fetch", () => {
    expect("fetch" in worker).toBe(false);
    expect(Object.keys(worker)).toEqual(["scheduled"]);
  });

  it("exports only the default, the relay entrypoint and the state object", () => {
    expect(Object.keys(entry).sort()).toEqual(["NinetyAdapterState", "NinetyRelay", "default"]);
  });
});

describe("scheduled", () => {
  it("runs one tick", async () => {
    // An adapter in error with a credential: its tick reports itself to the server, once.
    await inside(async (s) => {
      await s.putMeta(STATE_META, "error");
      await s.putSecret("credential", CREDENTIAL);
    });
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: "* * * * *" }), e);
    const calls = await sent();
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["PUT /api/v1/adapter/self"]);
    expect(calls[0].authorization).toBe(`Bearer ${CREDENTIAL}`);
  });

  it("an adapter that is off sends nothing", async () => {
    await worker.scheduled(createScheduledController({ scheduledTime: Date.now(), cron: "* * * * *" }), e);
    expect(await sent()).toEqual([]);
  });
});
