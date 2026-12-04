// The sync API's code against its contract, docs/SYNC-API.md, which the app
// builds against. A field, op or capability the server has but the doc doesn't
// name (or the reverse) fails here, so the two can't drift apart unnoticed.
// When this fails, change the doc or the code in the same commit.
import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { IndexCore } from "@potem/core/index/index-core";
import { openDatabase, sqlDb, transactor } from "../src/hosts/node/sqlite-db";
import { stateStore } from "../src/hosts/node/state-store";
import { ADAPTER_FIELDS, OPS, UPDATABLE } from "@potem/core/sync/mutations";
import type { FeedChange } from "@potem/core/index/change-feed";
import { API_ROUTES, handleApiRequest } from "@potem/core/api/router";
import { ADAPTER_ACTIONS, SELF_SYNCED_FIELDS } from "@potem/core/api/adapters";
import { buildNodeEnv } from "../src/hosts/node/env";
import { createHandler } from "../src/hosts/node/http";
import type { AppEnv } from "@potem/core/ports";

const DOC = readFileSync(new URL("../../../docs/SYNC-API.md", import.meta.url).pathname, "utf8");

// The body of the first ```json block after a heading.
function jsonAfter(heading: string): unknown {
  const at = DOC.indexOf(heading);
  if (at < 0) throw new Error(`heading not found: ${heading}`);
  const start = DOC.indexOf("```json", at) + "```json".length;
  return JSON.parse(DOC.slice(start, DOC.indexOf("```", start)));
}

// Every key path in a value, objects descended and arrays read through their
// first element: { a: { b: 1 }, c: [{ d: 1 }] } → a, a.b, c, c[].d.
// Values that are free-form by contract aren't descended: a Graph recurrence,
// and field_clock, whose keys are whichever fields have a clock.
const OPAQUE = new Set(["recurrence", "field_clock"]);
function keyPaths(v: unknown, prefix = ""): string[] {
  if (Array.isArray(v)) return v.length ? keyPaths(v[0], `${prefix}[]`) : [];
  if (!v || typeof v !== "object") return [];
  return Object.entries(v).flatMap(([k, child]) => {
    const path = prefix ? `${prefix}.${k}` : k;
    return OPAQUE.has(k) ? [path] : [path, ...keyPaths(child, path)];
  });
}

// A mirror holding one of everything the feed can carry, so every optional
// branch of the payload is present.
function populatedFeed(): FeedChange[] {
  const db = openDatabase(":memory:");
  const sql = sqlDb(db);
  const state = stateStore(db);
  const c = new IndexCore({ sql, transact: transactor(db), state, alarms: state, env: { TIMEZONE: "UTC" } as never });
  c.bootstrap();
  c.upsertList({ id: "L1", displayName: "Groceries", wellknownListName: "none", isOwner: true, isShared: false } as never);
  sql.exec("INSERT INTO list_groups (group_id, name, order_datetime) VALUES ('G1', 'Home', '2026-11-20T10:00:00Z')");
  sql.exec("UPDATE lists SET group_id = 'G1', order_datetime = '2026-11-20T10:00:00Z', theme_color = 'blue', theme_background = 'beach' WHERE list_id = 'L1'");
  c.upsertTask(
    {
      id: "T1", title: "milk", status: "notStarted", importance: "normal",
      lastModifiedDateTime: "2026-11-24T10:00:00Z", createdDateTime: "2026-11-20T10:00:00Z",
      body: { contentType: "text", content: "2%" }, categories: ["Red"],
      dueDateTime: { dateTime: "2026-11-25T00:00:00.0000000", timeZone: "UTC" },
      isReminderOn: true, reminderDateTime: { dateTime: "2026-11-25T14:00:00.0000000", timeZone: "UTC" },
    } as never,
    "L1",
  );
  c.replaceChecklistItems("T1", "L1", [{ id: "S1", displayName: "step", isChecked: false, createdDateTime: "2026-11-20T10:00:00Z" }] as never);
  c.replaceLinkedResources("T1", "L1", [{ id: "K1", webUrl: "https://example.com", displayName: "x", applicationName: "app" }] as never);
  c.replaceAttachments("T1", "L1", [
    { id: "A1", name: "a.pdf", size: 1, contentType: "application/pdf", "@odata.type": "#microsoft.graph.taskFileAttachment" },
  ] as never);
  // T1 belongs to an adapter, so its source is filled in.
  const t1 = sql.exec<{ sid: string }>("SELECT sid FROM entity_map WHERE kind = 'task' AND graph_id = 'T1'").one().sid;
  c.claimTaskSource(t1, "example", "42", "T1");
  c.setTaskSourceComments(t1, [{ author: "Pat Example", at: "2026-11-24T09:00:00Z", edited_at: null, text: "done?" }]);
  const r = c.syncChanges({ limit: 1000 });
  if (!r.ok) throw new Error(r.error);
  return r.page.changes;
}

describe("change feed matches section 4.2", () => {
  const example = jsonAfter("### 4.2 Response") as { changes: Array<Record<string, unknown>> };
  const feed = populatedFeed();

  for (const kind of ["list", "list_group", "task"]) {
    it(`${kind}: the server sends exactly the fields the doc shows`, () => {
      const documented = example.changes.find((c) => c.kind === kind && c.deleted === false);
      const sent = feed.find((c) => c.kind === kind && !c.deleted);
      expect(documented, `no live ${kind} in the 4.2 example`).toBeDefined();
      expect(sent, `no live ${kind} in the feed`).toBeDefined();
      expect(keyPaths(sent).sort()).toEqual(keyPaths(documented).sort());
    });
  }

  it("the backfill object has exactly the keys the doc shows", () => {
    const documented = (example as unknown as { backfill: Record<string, unknown> }).backfill;
    expect(documented, "the 4.2 example shows backfill").toBeDefined();
    const db = openDatabase(":memory:");
    const state = stateStore(db);
    const c = new IndexCore({ sql: sqlDb(db), transact: transactor(db), state, alarms: state, env: { TIMEZONE: "UTC" } as never });
    c.bootstrap();
    const r = c.syncChanges({ limit: 10 });
    if (!r.ok) throw new Error(r.error);
    expect(Object.keys(r.page.backfill).sort()).toEqual(Object.keys(documented).sort());
    expect(Object.keys(documented).sort()).toEqual(["failing", "remaining"]);
  });

  it("every source field is documented", () => {
    type WithSource = { data: { source: unknown } };
    const documented = example.changes.find((c) => c.kind === "task" && c.deleted === false) as unknown as WithSource;
    const sent = feed.find((c) => c.kind === "task" && !c.deleted) as unknown as WithSource;
    expect(typeof sent.data.source === "object" && sent.data.source !== null, "the populated task has a source").toBe(true);
    expect(typeof documented.data.source === "object" && documented.data.source !== null, "the 4.2 example shows a source").toBe(true);
    expect(keyPaths(sent.data.source).sort()).toEqual(keyPaths(documented.data.source).sort());
    for (const path of keyPaths(sent.data.source)) expect(DOC, `source.${path}`).toContain(`source.${path.split(".")[0].replace("[]", "")}`);
  });

  it("a deletion record carries only kind, id, seq and deleted", () => {
    const documented = example.changes.find((c) => c.deleted === true)!;
    expect(Object.keys(documented).sort()).toEqual(["deleted", "id", "kind", "seq"]);
  });

  it("every kind the feed sends is documented somewhere", () => {
    for (const kind of new Set(feed.map((c) => c.kind))) {
      expect(DOC, `kind ${kind}`).toContain(`"kind": "${kind}"`);
    }
  });
});

describe("mutations match section 5.2", () => {
  const section = DOC.slice(DOC.indexOf("### 5.2 Operations"), DOC.indexOf("### 5.3 Response"));
  const row = (op: string) => section.split("\n").find((l) => l.startsWith(`| \`${op}\` |`));

  for (const op of OPS) {
    it(`${op} has a row in the operations table`, () => {
      expect(row(op)).toBeDefined();
    });
  }

  for (const [op, fields] of Object.entries(UPDATABLE)) {
    it(`${op}: every updatable field is named in its row`, () => {
      const cells = row(op)?.split("|")[2] ?? "";
      for (const f of fields) expect(cells, `${op} field ${f}`).toContain(`\`${f}\``);
    });
  }

  it("the table names no op the server doesn't accept", () => {
    const documented = section
      .split("\n")
      .map((l) => /^\| `([a-z_]+\.[a-z_]+)` \|/.exec(l)?.[1])
      .filter((x): x is string => !!x);
    expect(documented.filter((op) => !(OPS as readonly string[]).includes(op))).toEqual([]);
  });
});

describe("adapter fields and errors match section 5.7", () => {
  const section = DOC.slice(DOC.indexOf("### 5.7 Adapters"), DOC.indexOf("## 6. Conflicts"));
  for (const [op, fields] of Object.entries(ADAPTER_FIELDS)) {
    for (const field of fields ?? []) {
      it(`${op} ${field} has a row`, () => {
        expect(section.split("\n").some((l) => l.startsWith(`| \`${op}\` | \`${field}\` |`))).toBe(true);
      });
    }
  }
  it("names the adapter statuses and errors", () => {
    for (const word of ["`reopen`", "`adapter_scope`", "`adapter_owned_link`", "`adapter_reserved_prefix`", "`duplicate_link`", "`ADOPT_PATCH_EXTERNAL_ID`"]) {
      expect([word, section.includes(word)]).toEqual([word, true]);
    }
  });
});

describe("capabilities match section 14.1", () => {
  // /sync/info as the route answers it: the index's capabilities and the
  // route's own (capabilities.adapters).
  async function routeInfo(): Promise<Record<string, unknown>> {
    const db = openDatabase(":memory:");
    const sql = sqlDb(db);
    const state = stateStore(db);
    const c = new IndexCore({ sql, transact: transactor(db), state, alarms: state, env: { TIMEZONE: "UTC" } as never });
    c.bootstrap();
    const env = {
      TIMEZONE: "America/Chicago",
      ownerIndex: () => ({ ...c, authState: async () => ({ epoch: "e1", reauth: null }), syncInfo: () => c.syncInfo() }),
      TODO_CACHE: { get: async () => null },
    } as unknown as AppEnv;
    const res = await handleApiRequest(
      new Request("https://srv.test/api/v1/sync/info"),
      env,
      { epoch: "e1", authorized_at: Date.now() } as never,
      { waitUntil: () => {} },
    );
    return (await res.json()) as Record<string, unknown>;
  }

  it("/sync/info's capabilities have the keys the doc shows", async () => {
    const info = (await routeInfo()) as { capabilities: Record<string, unknown> };
    const documented = jsonAfter("### 14.1") as { capabilities: Record<string, unknown> };
    expect(Object.keys(info.capabilities).sort()).toEqual(Object.keys(documented.capabilities).sort());
  });

  it("/sync/info with a token has the top-level fields the doc shows", async () => {
    const db = openDatabase(":memory:");
    const sql = sqlDb(db);
    const state = stateStore(db);
    const c = new IndexCore({ sql, transact: transactor(db), state, alarms: state, env: { TIMEZONE: "UTC" } as never });
    c.bootstrap();
    const env = {
      TIMEZONE: "America/Chicago",
      ownerIndex: () => ({ ...c, authState: async () => ({ epoch: "e1", reauth: null }), syncInfo: () => c.syncInfo() }),
      TODO_CACHE: { get: async () => null },
    } as unknown as AppEnv;
    const res = await handleApiRequest(
      new Request("https://srv.test/api/v1/sync/info"),
      env,
      { epoch: "e1", authorized_at: Date.now() } as never,
      { waitUntil: () => {} },
    );
    const info = (await res.json()) as Record<string, unknown>;
    const documented = jsonAfter("### 14.1") as Record<string, unknown>;
    expect(Object.keys(info).sort()).toEqual(Object.keys(documented).sort());
    expect(info.timezone).toBe("America/Chicago");
  });
});

describe("adapter settings and the adapter's report match section 5.8", () => {
  const section = DOC.slice(DOC.indexOf("### 5.8 Adapter settings"), DOC.indexOf("## 6. Conflicts"));

  it("the section exists", () => {
    expect(section.length).toBeGreaterThan(0);
  });

  for (const r of API_ROUTES.filter((r) => r.path.startsWith("/adapters") || r.path.startsWith("/adapter/"))) {
    it(`documents ${r.method} ${r.path}`, () => {
      expect(section).toContain(`\`${r.method} /api/v1${r.path}\``);
    });
  }

  it("names every action, error and rule", () => {
    const words = [
      ...ADAPTER_ACTIONS.map((a) => `\`${a}\``),
      ...SELF_SYNCED_FIELDS.map((f) => `\`${f}\``),
      "`adapter_unavailable`", "`adapter_bad_response`", "`invalid_state`", "`stale_settings`", "`invalid_settings`",
      "`adapter_forbidden`", "`body_too_large`", "`not_found`", "`Retry-After: 30`", "`Set-Cookie`", "`Cache-Control: no-store`",
      "`list_choices`", "`X-Potem-Adapter-Token`", "`X-Potem-Request-Id`", "`removed`", "`capabilities.adapters`",
      // The refusals and answers the apps act on by name.
      "`forget_pending`", "`confirmation_mismatch`", "`credential_revoked`", "`server_only`", "`token_missing`",
      "`secrets_unreadable`", "`budget_too_small`", "`invalid_request`", "`budget_exhausted`", "`backfill_failing`", "`revoke_all_connections`", "`confirm`",
    ];
    for (const w of words) expect([w, section.includes(w)]).toEqual([w, true]);
  });

  it("GET /api/v1/adapter/self answers with the fields the doc shows", async () => {
    const vars = {
      MS_TENANT_ID: "t", MS_CLIENT_ID: "c", MS_CLIENT_SECRET: "test-secret", OWNER_EMAIL: "owner@example.com",
      SERVICE_BASE_URL: "https://srv.test",
      ADAPTERS: JSON.stringify([{ id: "example", name: "Example", icon: "star", link_pattern: "^https://app\\.example\\.com/" }]),
    };
    const { env } = buildNodeEnv(openDatabase(":memory:"), vars);
    const index = env.ownerIndex();
    const { token, pendingHash } = await index.mintAdapterCredential("example");
    await index.commitAdapterCredential("example", pendingHash);
    const h = createHandler(env, { publicOrigin: "https://srv.test" });
    const res = await h.adapterApi(new Request("https://srv.test/api/v1/adapter/self", { headers: { authorization: `Bearer ${token}` } }));
    await h.drain();
    const documented = jsonAfter("#### `GET /api/v1/adapter/self`") as Record<string, unknown>;
    expect(res.status).toBe(200);
    expect(Object.keys((await res.json()) as object).sort()).toEqual(Object.keys(documented).sort());
  });
});
