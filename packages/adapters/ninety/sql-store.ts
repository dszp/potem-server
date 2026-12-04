// The AdapterStore's SQL and sealing, shared by both hosts. A host supplies
// only SqlRunner, one synchronous call over its SQLite (a Durable Object's
// `sql.exec(...).toArray()`, node:sqlite's `prepare(...).all(...)`), so the
// tables, the rev check and the at-rest sealing exist once and the same
// contract (store-contract.ts) holds for both.
import { checkSealKey, openAtRest, sealAtRest } from "../at-rest";
import { ADAPTER } from "./ids";
import { StaleSettings, type AdapterStore, type NinetySettings, type SecretName, type Snapshot, UnreadableSecret } from "./ports";
import { DEFAULT_SETTINGS } from "./settings";

// Runs one statement with positional bindings and returns its rows (none for
// a write). Synchronous: the store reads and writes before it awaits
// anything, so a settings save checks and moves the rev with no other
// request in between.
export type SqlRunner = (query: string, ...params: (string | number)[]) => Record<string, unknown>[];

const TABLES = ["settings", "secrets", "snapshots", "meta"] as const;

export class SqlAdapterStore implements AdapterStore {
  readonly #sql: SqlRunner;
  readonly #sealKey: string;

  constructor(sql: SqlRunner, sealKey: string) {
    checkSealKey(sealKey);
    this.#sql = sql;
    this.#sealKey = sealKey;
    sql("CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, rev INTEGER NOT NULL)");
    sql("CREATE TABLE IF NOT EXISTS secrets (name TEXT PRIMARY KEY, sealed TEXT NOT NULL)");
    sql("CREATE TABLE IF NOT EXISTS snapshots (id TEXT PRIMARY KEY, json TEXT NOT NULL)");
    sql("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
  }

  async getSettings(): Promise<{ settings: NinetySettings; rev: number }> {
    const row = this.#sql("SELECT json, rev FROM settings WHERE id = 1")[0];
    if (!row) return { settings: structuredClone(DEFAULT_SETTINGS), rev: 0 };
    return { settings: JSON.parse(row.json as string) as NinetySettings, rev: row.rev as number };
  }

  async putSettings(s: NinetySettings, rev: number): Promise<number> {
    const row = this.#sql("SELECT rev FROM settings WHERE id = 1")[0];
    const current = (row?.rev as number | undefined) ?? 0;
    if (rev !== current) throw new StaleSettings(current, rev);
    this.#sql("INSERT INTO settings (id, json, rev) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json, rev = excluded.rev", JSON.stringify(s), current + 1);
    return current + 1;
  }

  async getSecret(n: SecretName): Promise<string | null> {
    const row = this.#sql("SELECT sealed FROM secrets WHERE name = ?", n)[0];
    if (!row) return null;
    try {
      return await openAtRest(this.#sealKey, ADAPTER, n, row.sealed as string);
    } catch {
      throw new UnreadableSecret(n);
    }
  }

  async putSecret(n: SecretName, v: string): Promise<void> {
    const sealed = await sealAtRest(this.#sealKey, ADAPTER, n, v);
    this.#sql("INSERT INTO secrets (name, sealed) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET sealed = excluded.sealed", n, sealed);
  }

  async deleteSecret(n: SecretName): Promise<void> {
    this.#sql("DELETE FROM secrets WHERE name = ?", n);
  }

  async snapshot(id: string): Promise<Snapshot | null> {
    const row = this.#sql("SELECT json FROM snapshots WHERE id = ?", id)[0];
    return row ? (JSON.parse(row.json as string) as Snapshot) : null;
  }

  async putSnapshot(s: Snapshot): Promise<void> {
    this.#sql("INSERT INTO snapshots (id, json) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET json = excluded.json", s.id, JSON.stringify(s));
  }

  async deleteSnapshot(id: string): Promise<void> {
    this.#sql("DELETE FROM snapshots WHERE id = ?", id);
  }

  async snapshots(): Promise<Snapshot[]> {
    return this.#sql("SELECT json FROM snapshots").map((r) => JSON.parse(r.json as string) as Snapshot);
  }

  async getMeta(k: string): Promise<string | null> {
    const row = this.#sql("SELECT v FROM meta WHERE k = ?", k)[0];
    return row ? (row.v as string) : null;
  }

  async putMeta(k: string, v: string): Promise<void> {
    this.#sql("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, v);
  }

  async wipe(): Promise<void> {
    for (const t of TABLES) this.#sql(`DELETE FROM ${t}`);
  }
}

// The tables a host dumps for the contract's clear-text check.
export const ADAPTER_TABLES: readonly string[] = TABLES;
