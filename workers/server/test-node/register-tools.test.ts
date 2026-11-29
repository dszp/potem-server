// test-node/register-tools.test.ts
import { describe, it, expect, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTools, __tokenProviderForTest } from "@potem/core/mcp/register-tools";

describe("registerTools", () => {
  it("registers every tool with all three core hints", () => {
    const server = new McpServer({ name: "t", version: "0" });
    registerTools(server, { env: { TIMEZONE: "UTC" } as never });
    const tools = (server as unknown as { _registeredTools: Record<string, { annotations?: Record<string, unknown> }> })._registeredTools;
    expect(Object.keys(tools)).toContain("revoke_all_connections");
    expect(Object.keys(tools).length).toBe(52);
    for (const [name, t] of Object.entries(tools)) {
      expect(t.annotations, name).toMatchObject({ readOnlyHint: expect.any(Boolean), destructiveHint: expect.any(Boolean), openWorldHint: false });
    }
  });
});

// The stored source never changes while the server runs, so the tool layer
// reads it once per instance; on Cloudflare each read is a DO round trip.
describe("ToDoTools stored-source lookup", () => {
  const source = (stored: "standalone" | "graph") => ({ stored, configured: null, mismatch: false });
  const envWith = (syncSource: ReturnType<typeof vi.fn>) =>
    ({ TIMEZONE: "UTC", ownerIndex: () => ({ syncSource }) }) as never;

  it("reads the stored source once across calls", async () => {
    const syncSource = vi.fn().mockResolvedValue(source("standalone"));
    const tp = __tokenProviderForTest({ env: envWith(syncSource) });
    await expect(tp.getAccessToken()).rejects.toThrow();
    await expect(tp.getAccessToken()).rejects.toThrow();
    await expect(tp.forceRefresh()).rejects.toThrow();
    expect(syncSource).toHaveBeenCalledTimes(1);
  });

  it("shares one read between concurrent calls", async () => {
    let resolve!: (v: unknown) => void;
    const syncSource = vi.fn().mockReturnValue(new Promise((r) => (resolve = r)));
    const tp = __tokenProviderForTest({ env: envWith(syncSource) });
    const calls = Promise.allSettled([tp.getAccessToken(), tp.getAccessToken()]);
    resolve(source("standalone"));
    expect((await calls).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(syncSource).toHaveBeenCalledTimes(1);
  });

  it("does not keep a failed read", async () => {
    const syncSource = vi.fn().mockRejectedValueOnce(new Error("index down")).mockResolvedValue(source("standalone"));
    const tp = __tokenProviderForTest({ env: envWith(syncSource) });
    await expect(tp.getAccessToken()).rejects.toThrow("index down");
    await expect(tp.getAccessToken()).rejects.toThrow("unavailable_in_standalone_mode");
    await expect(tp.getAccessToken()).rejects.toThrow("unavailable_in_standalone_mode");
    expect(syncSource).toHaveBeenCalledTimes(2);
  });
});
