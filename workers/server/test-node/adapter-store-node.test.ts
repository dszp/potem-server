// The Node AdapterStore passes the same contract as the in-memory one and the
// Durable Object one, over a real 0600 file.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { storeContract } from "@potem/adapters/ninety/store-contract";
import { ADAPTER_TABLES } from "@potem/adapters/ninety/sql-store";
import { NodeAdapterStore, openAdapterDatabase } from "../src/hosts/node/adapter-store";

const SEAL_KEY = "test-seal-key-not-real-0123456789abcdef";
const dir = mkdtempSync(join(tmpdir(), "adapter-store-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

storeContract("node:sqlite", async () => {
  const db = openAdapterDatabase(join(dir, `s${n++}.db`));
  const store = new NodeAdapterStore(db, SEAL_KEY);
  const dump = async () => {
    const out: Record<string, unknown[]> = {};
    for (const t of ADAPTER_TABLES) out[t] = db.prepare(`SELECT * FROM ${t}`).all();
    return JSON.stringify(out);
  };
  const corrupt = async (n: string) => void db.prepare("UPDATE secrets SET sealed = ? WHERE name = ?").run("v1:AAAA", n);
  return { store, dump, corrupt };
});

describe("node adapter store", () => {
  it("refuses a short seal key", () => {
    const db = openAdapterDatabase(":memory:");
    expect(() => new NodeAdapterStore(db, "short")).toThrow("adapter_seal_key_invalid");
  });
});
