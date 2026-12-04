// Change feed (docs/SYNC-API.md section 4) on node:sqlite.
import { describe, it, expect } from "vitest";
import { openDatabase, sqlDb, transactor } from "../src/hosts/node/sqlite-db";
import { stateStore } from "../src/hosts/node/state-store";
import { IndexCore } from "@potem/core/index/index-core";
import { bareDate, countsAgainstTask } from "@potem/core/index/change-feed";
import { GraphError } from "@potem/core/graph/client";
import { SubstrateError } from "@potem/core/graph/substrate-client";
import { ReauthRequiredError } from "@potem/core/auth/reauth";
import { runBackfillFailureChecks, runChangeFeedChecks } from "../test/_change-feed-checks";

describe("change feed (node)", async () => {
  const db = openDatabase(":memory:");
  const state = stateStore(db);
  const c = new IndexCore({ sql: sqlDb(db), transact: transactor(db), state, alarms: state, env: { TIMEZONE: "UTC", OWNER_EMAIL: "o@example.com" } as never });
  c.bootstrap();
  const r = await runChangeFeedChecks(c);
  for (const [name, ok] of Object.entries(r)) it(name, () => expect(ok).toBe(true));
});

describe("backfill failures (node)", () => {
  const db = openDatabase(":memory:");
  const state = stateStore(db);
  const c = new IndexCore({ sql: sqlDb(db), transact: transactor(db), state, alarms: state, env: { TIMEZONE: "UTC", OWNER_EMAIL: "o@example.com" } as never });
  c.bootstrap();
  const r = runBackfillFailureChecks(c);
  for (const [name, ok] of Object.entries(r)) it(name, () => expect(ok).toBe(true));
});

describe("bareDate", () => {
  it("reads UTC-midnight and local-midnight storage as the same date", () => {
    expect(bareDate(Date.parse("2026-11-25T00:00:00Z"), "America/New_York")).toBe("2026-11-25");
    expect(bareDate(Date.parse("2026-11-25T05:00:00Z"), "America/New_York")).toBe("2026-11-25");
    expect(bareDate(Date.parse("2026-11-24T14:00:00Z"), "Australia/Brisbane")).toBe("2026-11-25"); // UTC+10
    expect(bareDate(Date.parse("2026-11-24T11:00:00Z"), "Pacific/Auckland")).toBe("2026-11-25"); // UTC+13
    expect(bareDate(Date.parse("2026-11-25T00:00:00Z"), "Pacific/Auckland")).toBe("2026-11-25");
    expect(bareDate(null, "UTC")).toBeNull();
  });
});

// A short outage must never give up on a backfill's worth of tasks, so only a
// Graph refusal that points at the task itself counts.
describe("countsAgainstTask", () => {
  const g = (status: number) => new GraphError(status, "x");
  for (const status of [400, 403, 405, 409, 410, 422, 418]) it(`counts a Graph ${status}`, () => expect(countsAgainstTask(g(status))).toBe(true));
  for (const status of [401, 404, 408, 429, 500, 502, 503, 504]) it(`does not count a Graph ${status}`, () => expect(countsAgainstTask(g(status))).toBe(false));
  it("does not count a re-auth or claims challenge", () => expect(countsAgainstTask(new ReauthRequiredError("claims_challenge"))).toBe(false));
  it("does not count a network error", () => expect(countsAgainstTask(new TypeError("fetch failed"))).toBe(false));
  it("does not count a Substrate error", () => expect(countsAgainstTask(new SubstrateError(403, "x"))).toBe(false));
  it("does not count a non-Graph error", () => expect(countsAgainstTask(new Error("boom"))).toBe(false));
});
