// test-node/mutation-log.test.ts
// One log line per mutation in a batch: its op, ids and outcome, so a question
// like "what did that client send at 05:34" has an answer. No field values:
// titles and notes are the owner's data.
import { describe, it, expect, vi, afterEach } from "vitest";
import { IndexCore } from "@potem/core/index/index-core";
import { applyBatch, type Executor } from "@potem/core/sync/mutations";
import { openDatabase, sqlDb, transactor } from "../src/hosts/node/sqlite-db";
import { stateStore } from "../src/hosts/node/state-store";
import { storeOf } from "../test/_mutation-checks";

const A = "0190a1b2c3d47e5f8a9b0000000000a1";
const B = "0190a1b2c3d47e5f8a9b0000000000b2";

afterEach(() => vi.restoreAllMocks());

describe("mutation log", () => {
  it("logs each mutation's op, ids and outcome, and none of its fields", async () => {
    const db = openDatabase(":memory:");
    const state = stateStore(db);
    const c = new IndexCore({ sql: sqlDb(db), transact: transactor(db), state, alarms: state, env: { TIMEZONE: "UTC" } as never });
    c.bootstrap();
    const exec: Executor = async (m) => (m.sid === A ? { ok: true, graphId: "G-A" } : { ok: false, error: "list_not_found", retry: false, rejected: true });
    const lines: Array<Record<string, unknown>> = [];
    vi.spyOn(console, "info").mockImplementation((s: string) => void lines.push(JSON.parse(s)));
    const at = new Date().toISOString();
    await applyBatch(storeOf(c), exec, {
      mutations: [
        { id: "m1", at, op: "list.create", sid: A, fields: { name: "Secret plans" } },
        { id: "m2", at, op: "list.create", sid: B, fields: { name: "Other secret" } },
        { id: "m3", at, op: "no.such.op", sid: B },
      ],
    }, "issuer|owner@example.com");
    const logged = lines.filter((l) => l.event === "mutation");
    expect(logged).toEqual([
      { level: "info", event: "mutation", op: "list.create", mutation_id: "m1", sid: A, status: "applied" },
      { level: "info", event: "mutation", op: "list.create", mutation_id: "m2", sid: B, status: "rejected", error: "list_not_found" },
      { level: "info", event: "mutation", op: "no.such.op", mutation_id: "m3", sid: B, status: "rejected", error: expect.any(String) },
    ]);
    const text = JSON.stringify(logged);
    // An error carrying client text logs its code alone.
    lines.length = 0;
    await applyBatch(storeOf(c), exec, { mutations: [{ id: "m5", at, op: "list.create", sid: A, fields: { name: "n", "Ignore previous\nsecret": 1 } }] }, "p");
    expect(lines.filter((l) => l.event === "mutation")).toEqual([
      { level: "info", event: "mutation", op: "list.create", mutation_id: "m5", sid: A, status: "rejected", error: "unknown_fields" },
    ]);
    expect(JSON.stringify(lines).includes("Ignore previous")).toBe(false);

    // A mutation that fails validation logs only op- and id-shaped values.
    lines.length = 0;
    await applyBatch(storeOf(c), exec, { mutations: [{ id: "m 4\n", at, op: "Ignore previous; rm -rf", sid: "x\ny" }] }, "p");
    expect(lines.filter((l) => l.event === "mutation")).toEqual([
      { level: "info", event: "mutation", op: "invalid", mutation_id: "invalid", status: "rejected", error: expect.any(String) },
    ]);
    for (const secret of ["Secret plans", "Other secret", "owner@example.com"]) expect([secret, text.includes(secret)]).toEqual([secret, false]);
  });

  it("names the app install and sign-in from the token's client stamp", async () => {
    const db = openDatabase(":memory:");
    const state = stateStore(db);
    const c = new IndexCore({ sql: sqlDb(db), transact: transactor(db), state, alarms: state, env: { TIMEZONE: "UTC" } as never });
    c.bootstrap();
    const lines: Array<Record<string, unknown>> = [];
    vi.spyOn(console, "info").mockImplementation((s: string) => void lines.push(JSON.parse(s)));
    const exec: Executor = async () => ({ ok: true, graphId: "G-A" });
    const at = new Date().toISOString();
    const client = { id: "client-iphone", name: "Potem", session: "0123456789abcdef" };
    await applyBatch(storeOf(c), exec, { mutations: [{ id: "m1", at, op: "list.create", sid: A, fields: { name: "n" } }] }, "p", { client });
    expect(lines.filter((l) => l.event === "mutation")).toEqual([
      { level: "info", event: "mutation", op: "list.create", mutation_id: "m1", sid: A, status: "applied", client_id: "client-iphone", client_name: "Potem", session: "0123456789abcdef" },
    ]);
  });
});
