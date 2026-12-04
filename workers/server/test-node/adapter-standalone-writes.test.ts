// Adapter writes in standalone mode, where the index is the only copy: the
// task_source row and the marked link go in with the task in one transaction,
// list.delete reads emptiness from the index, and adoption changes the link in
// place. The Graph-mode twin is runAdapterWriteChecks (test/_adapter-checks.ts).
import { describe, it, expect, vi, afterEach } from "vitest";
import { openDatabase } from "../src/hosts/node/sqlite-db";
import { prepareNodeEnv, type NodeEnv } from "../src/hosts/node/env";
import { createHandler } from "../src/hosts/node/http";
import { ORIGIN, oauthClient, stubMicrosoft } from "./_oauth-client";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ADAPTERS = JSON.stringify([{ id: "example", name: "Example", icon: "star", link_pattern: "^https://app\\.example\\.com/" }]);
const sid = (k: number) => `0190a1b2-c3d4-7e5f-8a9b-00000000d${String(k).padStart(3, "0")}`;
const NOW = Date.UTC(2026, 11, 3, 12);
const LIST_IN = sid(901);
const TASK_ADOPT = sid(902);
const LINK_ADOPT = sid(903);
const TASK_STRAY = sid(904);

async function setup() {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  stubMicrosoft("owner@example.com");
  const db = openDatabase(":memory:");
  const { env, core } = await prepareNodeEnv(db, {
    TIMEZONE: "UTC",
    OWNER_EMAIL: "owner@example.com",
    MS_TENANT_ID: "test-tenant",
    MS_CLIENT_ID: "test-client",
    MS_CLIENT_SECRET: "test-secret",
    SYNC_SOURCE: "standalone",
    ADAPTERS,
  });
  const handler = createHandler(env as NodeEnv, { publicOrigin: ORIGIN });
  const owner = oauthClient((r) => handler.fetch(r));
  const { access_token: ownerToken } = await owner.connect(`${ORIGIN}/api/v1`);
  await core.applyStandalone({ op: "list.create", sid: LIST_IN, name: "Scope" });
  await core.applyStandalone({ op: "task.create", sid: TASK_ADOPT, list: LIST_IN, fields: { title: "Adopt me" }, order: "2026-12-01T00:00:00Z", now_ms: NOW });
  await core.applyStandalone({ op: "link.create", sid: LINK_ADOPT, task: TASK_ADOPT, url: "https://app.example.com/r/9", title: "R9", application_name: "Example", external_id: "R-9" });
  const minted = await core.mintAdapterCredential("example");
  await core.commitAdapterCredential("example", minted.pendingHash);
  await core.addAdapterScope("example", [LIST_IN]);
  let n = 0;
  const send = async (fetch: (r: Request) => Promise<Response>, token: string, op: string, s: string, fields: Record<string, unknown>) => {
    const res = await fetch(
      new Request(`${ORIGIN}/api/v1/sync/mutations`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ client_id: "c", mutations: [{ id: `sa-m-${++n}`, at: new Date().toISOString(), op, sid: s, fields }] }),
      }),
    );
    return ((await res.json()) as { results: Array<{ status: string; error?: string }> }).results[0];
  };
  const adapter = (op: string, s: string, fields: Record<string, unknown>) => send((r) => handler.adapterApi(r), minted.token, op, s, fields);
  const ownerSend = (op: string, s: string, fields: Record<string, unknown>) => send((r) => handler.fetch(r), ownerToken, op, s, fields);
  const links = (taskSid: string) => core.syncTask(taskSid)?.data.links ?? [];
  return { core, handler, adapter, ownerSend, links, token: minted.token };
}

describe("adapter writes (standalone)", () => {
  it("task.create writes the task, its task_source row and its link together", async () => {
    const h = await setup();
    const r = await h.adapter("task.create", sid(1), {
      list_id: LIST_IN, title: "From upstream", source_external_id: "example:a1",
      link: { url: "https://app.example.com/r/a1", title: "A1", external_id: "example:a1" },
    });
    expect(r.status).toBe("applied");
    expect(await h.core.taskSource(sid(1))).toMatchObject({ adapter_id: "example", external_id: "a1" });
    expect(h.links(sid(1))).toMatchObject([{ url: "https://app.example.com/r/a1", external_id: "example:a1" }]);

    const dupUrl = await h.adapter("task.create", sid(2), {
      list_id: LIST_IN, title: "Again", source_external_id: "example:a2",
      link: { url: "https://app.example.com/r/a1", external_id: "example:a2" },
    });
    const dupMark = await h.adapter("task.create", sid(3), { list_id: LIST_IN, title: "Again", source_external_id: "example:a1", link: null });
    expect([dupUrl.error, dupMark.error]).toEqual(["duplicate_link", "duplicate_link"]);
    expect(h.core.syncTask(sid(2))).toBeNull();
    expect(h.core.syncTask(sid(3))).toBeNull();
    await h.handler.drain();
  });

  it("adoption marks the link in place and writes the row", async () => {
    const h = await setup();
    const r = await h.adapter("link.update", LINK_ADOPT, { external_id: "example:r9", url: "https://app.example.com/r/9" });
    expect(r).toMatchObject({ status: "applied" });
    expect(await h.core.taskSource(TASK_ADOPT)).toMatchObject({ adapter_id: "example", external_id: "r9" });
    expect(h.links(TASK_ADOPT)).toMatchObject([{ id: LINK_ADOPT, external_id: "example:r9" }]);
    const del = await h.ownerSend("link.delete", LINK_ADOPT, {});
    expect(del.error).toBe("adapter_owned_link");
    await h.handler.drain();
  });

  it("re-marking its own task outside scope applies; a different mark is adapter_scope", async () => {
    const h = await setup();
    const out = sid(20);
    const link = sid(21);
    expect((await h.adapter("task.create", sid(22), {
      list_id: LIST_IN, title: "Mine", source_external_id: "example:m1",
      link: { url: "https://app.example.com/r/m1", external_id: "example:m1" },
    })).status).toBe("applied");
    await h.core.applyStandalone({ op: "list.create", sid: out, name: "Elsewhere" });
    await h.core.applyStandalone({ op: "task.move", task: sid(22), list: out });
    await h.core.applyStandalone({ op: "link.delete", link: h.links(sid(22))[0].id });
    await h.core.applyStandalone({ op: "link.create", sid: link, task: sid(22), url: "https://app.example.com/r/m1", title: "M1", application_name: "Example" });
    const other = await h.adapter("link.update", link, { external_id: "example:m2", url: "https://app.example.com/r/m1" });
    expect(other).toMatchObject({ status: "rejected", error: "adapter_scope" });
    const same = await h.adapter("link.update", link, { external_id: "example:m1", url: "https://app.example.com/r/m1" });
    expect(same.status).toBe("applied");
    expect(h.links(sid(22))).toMatchObject([{ id: link, external_id: "example:m1" }]);
    await h.handler.drain();
  });

  it("list.delete reads emptiness from the index", async () => {
    const h = await setup();
    expect((await h.adapter("list.create", sid(10), { name: "Adapter list" })).status).toBe("applied");
    await h.core.applyStandalone({ op: "task.create", sid: TASK_STRAY, list: sid(10), fields: { title: "Unmarked" }, order: "2026-12-01T00:00:00Z", now_ms: NOW });
    expect((await h.adapter("list.delete", sid(10), {})).error).toBe("adapter_scope");
    expect((await h.adapter("list.delete", LIST_IN, {})).error).toBe("adapter_scope");
    await h.core.applyStandalone({ op: "task.delete", task: TASK_STRAY } as never);
    expect((await h.adapter("list.delete", sid(10), {})).status).toBe("applied");
    await h.handler.drain();
  });

  it("completed then reopen restores the owner's status; comments are capped", async () => {
    const h = await setup();
    await h.adapter("task.create", sid(1), { list_id: LIST_IN, title: "Owned", source_external_id: "example:a1", link: null });
    expect((await h.ownerSend("task.update", sid(1), { status: "waitingOnOthers" })).status).toBe("applied");
    await h.adapter("task.update", sid(1), { status: "completed" });
    expect(h.core.syncTask(sid(1))?.data.status).toBe("completed");
    await h.adapter("task.update", sid(1), { status: "reopen" });
    expect(h.core.syncTask(sid(1))?.data.status).toBe("waitingOnOthers");
    const comments = Array.from({ length: 51 }, (_, i) => ({ author: "Ann", at: new Date(NOW + i * 60_000).toISOString(), edited_at: null, text: `c${i}` }));
    expect((await h.adapter("task.update", sid(1), { source_comments: comments })).status).toBe("applied");
    expect(await h.core.taskSource(sid(1))).toMatchObject({ comments_dropped: 1 });
    await h.handler.drain();
  });

  it("the feed carries source and comments; the body is the description as written", async () => {
    const h = await setup();
    await h.adapter("task.create", sid(30), {
      list_id: LIST_IN, title: "With comments", body: "Desc", source_external_id: "example:c1",
      link: { url: "https://app.example.com/r/c1", title: "C1", external_id: "example:c1" },
    });
    const comment = { author: "Pat Example", at: "2026-12-01T10:00:00.000Z", edited_at: null, text: "noted" };
    expect((await h.adapter("task.update", sid(30), { source_comments: [comment] })).status).toBe("applied");
    const res = await h.handler.adapterApi(
      new Request(`${ORIGIN}/api/v1/tasks/${sid(30)}`, { headers: { authorization: `Bearer ${h.token}` } }),
    );
    const t = ((await res.json()) as { data: { body: { content: string } | null; source: unknown } }).data;
    expect(t.body?.content).toBe("Desc");
    expect(t.source).toEqual({
      adapter: "example", external_id: "c1", url: "https://app.example.com/r/c1", name: "Example",
      comments: [comment], comments_dropped: 0, body_unreadable: false,
    });
  });
});
