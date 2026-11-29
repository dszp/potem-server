// test-node/order-format-index.test.ts
// Every order value the index stores has one form (util/order-format.ts), so
// the server's own text ORDER BY and every client's text sort agree with time.
import { describe, it, expect } from "vitest";
import { openDatabase, sqlDb, transactor } from "../src/hosts/node/sqlite-db";
import { stateStore } from "../src/hosts/node/state-store";
import { prepareNodeEnv } from "../src/hosts/node/env";
import { IndexCore } from "@potem/core/index/index-core";
import { applyMigrations, LATEST_SCHEMA_VERSION } from "@potem/core/index/migrations";
import { SCHEMA_DDL } from "@potem/core/index/sql";
import type { SqlDb } from "@potem/core/ports";

const FORM = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/;
const ORDER_COLUMNS: Array<[string, string, string]> = [
  ["tasks", "task_id", "order_datetime"],
  ["tasks", "task_id", "committed_order"],
  ["checklist_items", "item_id", "order_datetime"],
  ["lists", "list_id", "order_datetime"],
  ["list_groups", "group_id", "order_datetime"],
];
// Each stored order value, labelled table.column:key, so a failure names the row.
function storedOrders(sql: SqlDb): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [table, key, col] of ORDER_COLUMNS) {
    for (const r of sql.exec<Record<string, string>>(`SELECT ${key} AS k, ${col} AS v FROM ${table} WHERE ${col} IS NOT NULL`).toArray()) {
      out[`${table}.${col}:${r.k}`] = r.v;
    }
  }
  return out;
}
const expectOneForm = (sql: SqlDb) => {
  const orders = storedOrders(sql);
  expect(Object.keys(orders).length).toBeGreaterThan(0);
  for (const [where, v] of Object.entries(orders)) expect([where, v]).toEqual([where, expect.stringMatching(FORM)]);
};

describe("order values in the index (graph mode)", () => {
  it("each write path stores the one form", () => {
    const db = openDatabase(":memory:");
    const sql = sqlDb(db);
    const state = stateStore(db);
    const c = new IndexCore({ sql, transact: transactor(db), state, alarms: state, env: { TIMEZONE: "UTC" } as never });
    c.bootstrap();
    c.upsertList({ id: "L", displayName: "Errands", wellknownListName: "none", isOwner: true, isShared: false } as never);
    c.upsertTask({ id: "T", title: "t", status: "notStarted", lastModifiedDateTime: "2026-11-28T10:00:00Z" } as never, "L");
    c.upsertChecklistItem("T", "L", { id: "S", displayName: "s", isChecked: false, createdDateTime: "2026-11-28T10:00:00Z" } as never);

    c.updateMyDayFields("T", { committed_order: "2026-11-28T23:10:17Z", order_datetime: "2026-11-28T23:10:36.123Z" });
    c.setStepOrder("T", "S", "2026-11-28T23:10:36.8014458Z");
    c.storeFolderGroup({ Id: "G", Name: "Home", OrderDateTime: "2026-11-28T18:10:36.25-05:00" } as never);
    c.storeFolderAppearance({ Id: "L", ParentFolderGroupId: "G", OrderDateTime: "2026-11-28T23:10:17.5Z" } as never);

    expectOneForm(sql);
    expect(storedOrders(sql)).toMatchObject({
      "tasks.committed_order:T": "2026-11-28T23:10:17.0000000Z",
      "tasks.order_datetime:T": "2026-11-28T23:10:36.1230000Z",
      "checklist_items.order_datetime:S": "2026-11-28T23:10:36.8014458Z",
      "list_groups.order_datetime:G": "2026-11-28T23:10:36.2500000Z",
      "lists.order_datetime:L": "2026-11-28T23:10:17.5000000Z",
    });
  });

  it("an unchanged value written again in another form logs nothing", () => {
    const db = openDatabase(":memory:");
    const sql = sqlDb(db);
    const state = stateStore(db);
    const c = new IndexCore({ sql, transact: transactor(db), state, alarms: state, env: { TIMEZONE: "UTC" } as never });
    c.bootstrap();
    c.upsertList({ id: "L", displayName: "Errands", wellknownListName: "none", isOwner: true, isShared: false } as never);
    c.upsertTask({ id: "T", title: "t", status: "notStarted", lastModifiedDateTime: "2026-11-28T10:00:00Z" } as never, "L");
    c.updateMyDayFields("T", { committed_order: "2026-11-28T23:10:17Z" });
    const top = () => sql.exec<{ s: number }>("SELECT max(seq) s FROM sync_log").one().s;
    const before = top();
    c.updateMyDayFields("T", { committed_order: "2026-11-28T23:10:17.0000000Z" });
    c.updateMyDayFields("T", { committed_order: "2026-11-28T23:10:17.000Z" });
    expect(top()).toBe(before);
  });
});

describe("order values in the index (standalone mode)", () => {
  it("each write path stores the one form", async () => {
    const db = openDatabase(":memory:");
    const { core } = await prepareNodeEnv(db, {
      TIMEZONE: "UTC", MS_TENANT_ID: "t", MS_CLIENT_ID: "c", MS_CLIENT_SECRET: "test-secret",
      OWNER_EMAIL: "test-owner@example.com", SYNC_SOURCE: "standalone",
    });
    const [L, G, T, S] = ["1", "2", "3", "4"].map((n) => n.padStart(32, "0"));
    await core.applyStandalone({ op: "list.create", sid: L, name: "Errands", order: "2026-11-28T23:10:17Z" });
    await core.applyStandalone({ op: "list_group.create", sid: G, name: "Home", order: "2026-11-28T23:10:18.5Z" });
    await core.applyStandalone({ op: "task.create", sid: T, list: L, fields: { title: "t", checklist: [{ sid: S, title: "s" }] } as never, order: "2026-11-28T23:10:19.123Z", now_ms: Date.now() });
    await core.applyStandalone({ op: "task.order", task: T, order: "2026-11-28T23:10:20Z" });
    await core.applyStandalone({ op: "step.order", step: S, order: "2026-11-28T23:10:21Z" });
    await core.applyStandalone({ op: "myday", task: T, committed_day: "2026-11-28", committed_order: "2026-11-28T23:10:22Z" });
    await core.applyStandalone({ op: "list.appearance", list: L, order: "2026-11-28T23:10:23Z" });
    await core.applyStandalone({ op: "list_group.update", group: G, order: "2026-11-28T23:10:24Z" });
    expectOneForm(sqlDb(db));
  });
});

describe("migration: one order form", () => {
  it("rewrites stored values and logs each changed row for the feed", () => {
    const db = openDatabase(":memory:");
    const sql = sqlDb(db);
    sql.exec(SCHEMA_DDL);
    applyMigrations(sql, 13);
    sql.exec("INSERT INTO lists (list_id, display_name, wellknown, is_owner, is_shared, order_datetime) VALUES ('L', 'Errands', 'none', 1, 0, '2026-11-28T23:10:17.5Z')");
    sql.exec("INSERT INTO list_groups (group_id, name, order_datetime) VALUES ('G', 'Home', '2026-11-28T23:10:18Z')");
    sql.exec("INSERT INTO tasks (task_id, list_id, title, status, committed_order, order_datetime) VALUES ('T', 'L', 't', 'notStarted', '2026-11-28T23:10:17Z', '2026-11-28T23:10:36.8014458Z')");
    sql.exec("INSERT INTO tasks (task_id, list_id, title, status, order_datetime) VALUES ('U', 'L', 'u', 'notStarted', '2026-11-28T23:10:36.0000000Z')");
    sql.exec("INSERT INTO checklist_items (item_id, task_id, list_id, display_name, is_checked, order_datetime) VALUES ('S', 'U', 'L', 's', 0, '2026-11-28T23:10:19Z')");
    sql.exec("INSERT INTO tasks (task_id, list_id, title, status, order_datetime) VALUES ('V', 'L', 'v', 'notStarted', '2026-11-28T23:10:40Z')");
    sql.exec("INSERT INTO tasks (task_id, list_id, title, status, order_datetime) VALUES ('W', 'L', 'w', 'notStarted', '2026-11-28T23:10:41.0000000Z')");
    const seqOf = (kind: string, id: string) =>
      sql.exec<{ seq: number }>(
        "SELECT l.seq FROM sync_log l JOIN entity_map m ON m.kind = l.kind AND m.sid = l.sid WHERE l.kind = ? AND m.graph_id = ?",
        kind, id,
      ).one().seq;
    const before = { L: seqOf("list", "L"), G: seqOf("list_group", "G"), T: seqOf("task", "T"), U: seqOf("task", "U"), V: seqOf("task", "V"), W: seqOf("task", "W") };
    applyMigrations(sql);
    expectOneForm(sql);
    expect(storedOrders(sql)).toMatchObject({
      "lists.order_datetime:L": "2026-11-28T23:10:17.5000000Z",
      "tasks.committed_order:T": "2026-11-28T23:10:17.0000000Z",
      "tasks.order_datetime:T": "2026-11-28T23:10:36.8014458Z",
    });
    // Rows whose value changed are logged again (a step's change logs its task:
    // U's own order is already in the one form); W, with nothing to rewrite, isn't.
    expect(seqOf("list", "L")).toBeGreaterThan(before.L);
    expect(seqOf("list_group", "G")).toBeGreaterThan(before.G);
    expect(seqOf("task", "T")).toBeGreaterThan(before.T);
    expect(seqOf("task", "U")).toBeGreaterThan(before.U);
    expect(seqOf("task", "V")).toBeGreaterThan(before.V); // order_datetime its only change
    expect(seqOf("task", "W")).toBe(before.W); // already in the one form
  });
});
