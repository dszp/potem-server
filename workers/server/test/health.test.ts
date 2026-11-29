// healthResponse on Workers, the body of the Worker's /health (worker.ts can't
// load in this pool). The Node host's /health is tested in
// test-node/sync-source.test.ts.
import { describe, it, expect } from "vitest";
import { healthResponse } from "@potem/core/health";
import { testAppEnv } from "./_app-env";

describe("healthResponse (workers)", () => {
  it("answers 200 with the source when the index answers", async () => {
    const res = await healthResponse(testAppEnv());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, service: "mstodo-mcp", source: "graph" });
  });

  it("answers 503 index_unavailable when the Durable Object fails", async () => {
    const env = { ...testAppEnv(), ownerIndex: () => ({ syncSource: () => Promise.reject(new Error("DO reset")) }) } as unknown as ReturnType<typeof testAppEnv>;
    const res = await healthResponse(env);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, service: "mstodo-mcp", error: "index_unavailable" });
  });
});
