import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dailyDatabaseBackup } from "../src/hosts/node/db-backup";
import { backupKeep, InvalidConfigError } from "../src/hosts/node/env";
import { openDatabase } from "../src/hosts/node/sqlite-db";
import type { StateStore } from "@potem/core/ports";

function memoryState(): StateStore {
  const m = new Map<string, unknown>();
  return {
    get: async <T>(k: string) => m.get(k) as T | undefined,
    put: async (k: string, v: unknown) => void m.set(k, v),
    delete: async (k: string) => m.delete(k),
  } as unknown as StateStore;
}

const DAY = 24 * 3_600_000;
const T0 = Date.UTC(2026, 11, 1, 3, 4, 5);

describe("backupKeep", () => {
  it("defaults to 7 copies in standalone mode and off with Microsoft To Do", () => {
    expect(backupKeep(undefined, "standalone")).toBe(7);
    expect(backupKeep("", "standalone")).toBe(7);
    expect(backupKeep(undefined, "graph")).toBe(0);
  });

  it("takes a whole number from 0 to 365", () => {
    expect(backupKeep("0", "standalone")).toBe(0);
    expect(backupKeep("3", "graph")).toBe(3);
    expect(backupKeep("365", "standalone")).toBe(365);
  });

  for (const bad of ["-1", "366", "2.5", "seven", "1e2", " 3"]) {
    it(`refuses ${JSON.stringify(bad)}`, () => {
      expect(() => backupKeep(bad, "standalone")).toThrow(InvalidConfigError);
    });
  }
});

describe("dailyDatabaseBackup", () => {
  let dir: string;
  let db: DatabaseSync;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "potem-backup-"));
    db = openDatabase(join(dir, "mstodo.sqlite"));
    db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('one');");
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const backups = () => readdirSync(join(dir, "backups")).sort();

  it("writes a copy that opens and holds the rows, with an owner-only directory", async () => {
    let now = T0;
    const run = dailyDatabaseBackup({ db, dbPath: join(dir, "mstodo.sqlite"), dir: join(dir, "backups"), keep: 7, state: memoryState(), now: () => now });
    await run();
    expect(backups()).toEqual(["mstodo-20261201T030405Z.sqlite"]);
    expect(statSync(join(dir, "backups")).mode & 0o777).toBe(0o700);
    const copy = new DatabaseSync(join(dir, "backups", "mstodo-20261201T030405Z.sqlite"), { readOnly: true });
    expect(copy.prepare("SELECT v FROM t").all()).toEqual([{ v: "one" }]);
    copy.close();
    now += 1000;
    await run();
    expect(backups()).toHaveLength(1);
  });

  it("runs once a day, counting the last attempt across restarts", async () => {
    const state = memoryState();
    let now = T0;
    const make = () => dailyDatabaseBackup({ db, dbPath: join(dir, "mstodo.sqlite"), dir: join(dir, "backups"), keep: 7, state, now: () => now });
    await make()();
    now += DAY - 1;
    await make()();
    expect(backups()).toHaveLength(1);
    now += 1;
    await make()();
    expect(backups()).toHaveLength(2);
  });

  it("keeps the newest copies and leaves other files alone", async () => {
    let now = T0;
    const run = dailyDatabaseBackup({ db, dbPath: join(dir, "mstodo.sqlite"), dir: join(dir, "backups"), keep: 2, state: memoryState(), now: () => now });
    await run();
    writeFileSync(join(dir, "backups", "notes.txt"), "mine");
    for (let i = 0; i < 3; i++) {
      now += DAY;
      await run();
    }
    expect(backups()).toEqual(["mstodo-20261203T030405Z.sqlite", "mstodo-20261204T030405Z.sqlite", "notes.txt"]);
  });

  it("does nothing when keep is 0", async () => {
    const run = dailyDatabaseBackup({ db, dbPath: join(dir, "mstodo.sqlite"), dir: join(dir, "backups"), keep: 0, state: memoryState(), now: () => T0 });
    await run();
    expect(readdirSync(dir)).not.toContain("backups");
  });

  it("logs a failure and tries again tomorrow, not every heartbeat", async () => {
    const state = memoryState();
    let now = T0;
    writeFileSync(join(dir, "backups"), "a file where the directory should be");
    const run = dailyDatabaseBackup({ db, dbPath: join(dir, "mstodo.sqlite"), dir: join(dir, "backups"), keep: 7, state, now: () => now });
    await expect(run()).resolves.toBeUndefined();
    expect(await state.get("backup:last_ms")).toBe(T0);
  });
});
