// The Ninety adapter's AdapterStore on Node: its own SQLite file (ADAPTER_DB),
// apart from the server's database so the adapter's sealed secrets and
// snapshots can be backed up, wiped or moved on their own. The SQL and the
// sealing are the shared ones (packages/adapters/ninety/sql-store.ts), the
// same code the Durable Object store runs.
import { chmodSync, closeSync, openSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { SqlAdapterStore } from "@potem/adapters/ninety/sql-store";
import { openDatabase } from "./sqlite-db";

// Created 0600 before SQLite opens it (SQLite gives its -wal and -shm files
// the main file's mode); an existing file is tightened too.
export function openAdapterDatabase(path: string): DatabaseSync {
  if (path !== ":memory:") {
    closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
  }
  return openDatabase(path);
}

export class NodeAdapterStore extends SqlAdapterStore {
  constructor(db: DatabaseSync, sealKey: string) {
    super((query, ...params) => db.prepare(query).all(...params) as Record<string, unknown>[], sealKey);
  }
}
