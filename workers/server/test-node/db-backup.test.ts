import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dailyDatabaseBackup, prepareBackupDir } from "../src/hosts/node/db-backup";
import { log } from "@potem/core/log";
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

  it("logs a failure, leaves no partial copy, and tries again in an hour", async () => {
    const state = memoryState();
    let now = T0;
    const error = vi.spyOn(log, "error");
    writeFileSync(join(dir, "backups"), "a file where the directory should be");
    const run = dailyDatabaseBackup({ db, dbPath: join(dir, "mstodo.sqlite"), dir: join(dir, "backups"), keep: 7, state, now: () => now });
    await expect(run()).resolves.toBeUndefined();
    expect(error.mock.calls.map(([event]) => event)).toEqual(["db_backup_failed"]);
    error.mockRestore();
    rmSync(join(dir, "backups"));
    now += 3_600_000 - 1;
    await run();
    expect(readdirSync(dir)).not.toContain("backups");
    now += 1;
    await run();
    expect(backups()).toEqual(["mstodo-20261201T040405Z.sqlite"]);
  });

  it("removes the temporary file a killed copy left, and never counts it as a copy", async () => {
    mkdirSync(join(dir, "backups"));
    writeFileSync(join(dir, "backups", "mstodo-20261130T030405Z.sqlite.tmp"), "partial");
    writeFileSync(join(dir, "backups", "mstodo-20261130T030405Z.sqlite.tmp-journal"), "partial");
    const run = dailyDatabaseBackup({ db, dbPath: join(dir, "mstodo.sqlite"), dir: join(dir, "backups"), keep: 7, state: memoryState(), now: () => T0 });
    await run();
    expect(backups()).toEqual(["mstodo-20261201T030405Z.sqlite"]);
  });

  it("makes each copy start a new cursor epoch, so clients run a full sync after a restore", async () => {
    db.exec("CREATE TABLE sync_meta (id INTEGER PRIMARY KEY CHECK (id = 1), epoch TEXT NOT NULL); INSERT INTO sync_meta VALUES (1, 'original');");
    db.exec("CREATE TABLE instance_lock (id INTEGER PRIMARY KEY CHECK (id = 1), holder TEXT NOT NULL, heartbeat_at INTEGER NOT NULL); INSERT INTO instance_lock VALUES (1, 'me', 1);");
    const run = dailyDatabaseBackup({ db, dbPath: join(dir, "mstodo.sqlite"), dir: join(dir, "backups"), keep: 7, state: memoryState(), now: () => T0 });
    await run();
    const path = join(dir, "backups", "mstodo-20261201T030405Z.sqlite");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const copy = new DatabaseSync(path, { readOnly: true });
    const { epoch } = copy.prepare("SELECT epoch FROM sync_meta").get() as { epoch: string };
    expect(epoch).not.toBe("original");
    expect(epoch).toMatch(/^[0-9a-f]{16}$/);
    expect(copy.prepare("SELECT count(*) AS n FROM instance_lock").get()).toEqual({ n: 0 });
    copy.close();
    expect(db.prepare("SELECT epoch FROM sync_meta").get()).toEqual({ epoch: "original" });
  });

  it("makes a copy when the clock was set back", async () => {
    const state = memoryState();
    await state.put("backup:last_ms", T0 + 10 * DAY);
    const run = dailyDatabaseBackup({ db, dbPath: join(dir, "mstodo.sqlite"), dir: join(dir, "backups"), keep: 7, state, now: () => T0 });
    await run();
    expect(backups()).toEqual(["mstodo-20261201T030405Z.sqlite"]);
  });

  it("never deletes the copy it just wrote, even when an older-named copy is newer by the clock", async () => {
    mkdirSync(join(dir, "backups"));
    writeFileSync(join(dir, "backups", "mstodo-20301201T000000Z.sqlite"), "made while the clock ran ahead");
    const run = dailyDatabaseBackup({ db, dbPath: join(dir, "mstodo.sqlite"), dir: join(dir, "backups"), keep: 1, state: memoryState(), now: () => T0 });
    await run();
    expect(backups()).toEqual(["mstodo-20261201T030405Z.sqlite"]);
  });

  it("leaves a directory that happens to match a copy's name alone", async () => {
    mkdirSync(join(dir, "backups", "mstodo-20200101T000000Z.sqlite"), { recursive: true });
    const error = vi.spyOn(log, "error");
    const run = dailyDatabaseBackup({ db, dbPath: join(dir, "mstodo.sqlite"), dir: join(dir, "backups"), keep: 1, state: memoryState(), now: () => T0 });
    await run();
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
    expect(backups()).toEqual(["mstodo-20200101T000000Z.sqlite", "mstodo-20261201T030405Z.sqlite"]);
  });
});

describe("prepareBackupDir", () => {
  it("creates the directory owner-only and tightens an existing one", () => {
    const root = mkdtempSync(join(tmpdir(), "potem-backup-"));
    prepareBackupDir(join(root, "a", "b"));
    expect(statSync(join(root, "a", "b")).mode & 0o777).toBe(0o700);
    mkdirSync(join(root, "open"), { mode: 0o755 });
    prepareBackupDir(join(root, "open"));
    expect(statSync(join(root, "open")).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(root, "open"))).toEqual([]);
    rmSync(root, { recursive: true, force: true });
  });

  it("throws when the path can't be a writable directory", () => {
    const root = mkdtempSync(join(tmpdir(), "potem-backup-"));
    writeFileSync(join(root, "file"), "x");
    expect(() => prepareBackupDir(join(root, "file"))).toThrow();
    rmSync(root, { recursive: true, force: true });
  });
});
