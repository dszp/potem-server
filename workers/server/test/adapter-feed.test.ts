// Durable Object twin of the feed checks in test-node/adapter-store.test.ts.
// A file of its own: the object's storage lasts the whole file, and these
// checks start from an empty index (ADAPTERS empty, no task owned).
import { describe, it, expect, afterEach, vi } from "vitest";
import { env, createExecutionContext } from "cloudflare:test";
import { handleAdapterApi } from "@potem/core/adapters/auth";
import { appEnv } from "../src/hosts/cloudflare/env";
import { oauthFront } from "../src/hosts/shared/oauth";
import { runAdapterFeedChecks } from "./_adapter-checks";
import { ORIGIN } from "../test-node/_oauth-client";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the adapter's feed (workers)", () => {
  it("the feed's source, the adapter's feed and comments in the Graph body", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const raw = env as unknown as Env;
    const r = await runAdapterFeedChecks({
      // The pool's bindings turn My Day on; these checks need it off.
      env: { ...appEnv(raw), ENABLE_MY_DAY: "false" },
      publicFetch: (e, req) =>
        oauthFront<Env>({ origin: ORIGIN, toAppEnv: () => e, mcpHandler: { fetch: async () => new Response("mcp") } }).fetch(
          req,
          raw,
          createExecutionContext(),
        ),
      adapterFetch: (e, req) => handleAdapterApi(req, e, createExecutionContext()),
      principalOf: async () => null,
    });
    expect(Object.entries(r).filter(([, ok]) => !ok).map(([name]) => name)).toEqual([]);
  }, 15_000);
});
