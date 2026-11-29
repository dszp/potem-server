// test-node/standalone-list-sync.test.ts
import { describe, it, expect } from "vitest";
import { openDatabase } from "../src/hosts/node/sqlite-db";
import { prepareNodeEnv } from "../src/hosts/node/env";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "@potem/core/mcp/server";
import { registerTools } from "@potem/core/mcp/register-tools";
import type { ListsConfigChange } from "@potem/core/config/sync-policy";

// In standalone mode the index is the only copy of a list's tasks. Excluding a list
// hides it and its tasks from the apps; it never deletes them, and switching
// the list back on brings them back under the same ids.
describe("standalone mode: excluding a list", () => {
  const setup = async () => {
    const { core, env } = await prepareNodeEnv(openDatabase(":memory:"), {
      TIMEZONE: "UTC", MS_TENANT_ID: "t", MS_CLIENT_ID: "c", MS_CLIENT_SECRET: "test-secret",
      OWNER_EMAIL: "test-owner@example.com", SYNC_SOURCE: "standalone",
    });
    const [L, T] = ["1", "2"].map((n) => n.padStart(32, "0"));
    await core.applyStandalone({ op: "list.create", sid: L, name: "Archive" });
    await core.applyStandalone({ op: "task.create", sid: T, list: L, fields: { title: "Keep me" }, order: new Date().toISOString(), now_ms: Date.now() });
    const page0 = (r: ReturnType<typeof core.syncChanges>) => {
      if (!r.ok) throw new Error(r.error);
      return r.page;
    };
    let cursor = page0(core.syncChanges({})).cursor;
    const pull = () => {
      const page = page0(core.syncChanges({ cursor }));
      cursor = page.cursor;
      return Object.fromEntries(page.changes.map((c) => [`${c.kind}:${c.id}`, c.deleted ? "deleted" : (c.data as { title?: string; name?: string })]));
    };
    return { core, env, L, T, pull, page0 };
  };

  for (const [how, exclude] of [
    ["a pattern", { patterns: [{ pattern: "^Archive$", flags: "i", type: "excluded" as const }], overrides: { ["1".padStart(32, "0")]: null } }],
    ["a pin", { overrides: { ["1".padStart(32, "0")]: "excluded" as const } }],
  ] as Array<[string, ListsConfigChange]>) {
    it(`hides the list by ${how} and brings it back unchanged`, async () => {
      const { core, L, T, pull, page0 } = await setup();
      await core.updateListsConfig(exclude);
      expect(pull()).toMatchObject({ [`list:${L}`]: "deleted", [`task:${T}`]: "deleted" });
      expect(core.excludedLists().map((l) => l.id)).toEqual([L]);
      expect(core.syncTask(T)).toBeNull();
      expect(page0(core.syncChanges({})).changes.map((c) => c.id)).not.toContain(T);

      await core.updateListsConfig({ patterns: [], overrides: { [L]: "todo" } });
      expect(pull()).toMatchObject({ [`list:${L}`]: { name: "Archive" }, [`task:${T}`]: { title: "Keep me" } });
      expect(core.syncTask(T)?.data).toMatchObject({ title: "Keep me" });
    });
  }

  it("the MCP tools still read a hidden list, without a not-mirrored label", async () => {
    const { core, env, L, T } = await setup();
    await core.updateListsConfig({ overrides: { [L]: "excluded" } });
    const server = createMcpServer();
    registerTools(server, { env });
    const client = new Client({ name: "t", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const res = (await client.callTool({ name: "query_tasks", arguments: { lists: [L] } })) as { content: Array<{ text: string }> };
    const body = JSON.parse(res.content[0].text);
    expect(body.tasks.map((t: { task_id?: string; id?: string }) => t.task_id ?? t.id)).toEqual([T]);
    expect(body.not_mirrored).toBeUndefined();
  });
});
