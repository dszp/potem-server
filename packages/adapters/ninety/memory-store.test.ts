import { describe, expect, it } from "vitest";
import { createMemoryStore } from "./memory-store";
import type { SecretName } from "./ports";
import { CONTRACT_SECRETS, clearTextLeaks, storeContract } from "./store-contract";

const SEAL_KEY = "test-seal-key-not-real-0123456789abcdef";

storeContract("in-memory", async () => {
  const m = createMemoryStore({ sealKey: SEAL_KEY });
  return { store: m.store, dump: async () => m.dump(), corrupt: async (n) => m.corrupt(n) };
});

describe("in-memory store", () => {
  it("refuses a missing or short seal key", () => {
    expect(() => createMemoryStore({ sealKey: "" })).toThrow("adapter_seal_key_invalid");
    expect(() => createMemoryStore({ sealKey: "short" })).toThrow("adapter_seal_key_invalid");
  });
});

// A store that leaks each secret it is given, in one encoding, beside the
// sealed copy: the contract's clear-text check must catch every one.
const bytes = (s: string) => new TextEncoder().encode(s);
const b64 = (s: string) => btoa(String.fromCharCode(...bytes(s)));
const LEAKS: Record<string, (s: string) => string> = {
  raw: (s) => s,
  base64: b64,
  base64url: (s) => b64(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
  "hex lower": (s) => [...bytes(s)].map((b) => b.toString(16).padStart(2, "0")).join(""),
  "hex upper": (s) => [...bytes(s)].map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase(),
  // A whole row encoded, so the secret starts at every offset within a 3-byte group.
  ...Object.fromEntries(
    [0, 1, 2].map((k) => [`base64 of a JSON row, ${k} bytes of padding`, (s: string) => b64(" ".repeat(k) + JSON.stringify({ value: s }) + "\n")]),
  ),
  "base64url of a JSON row": (s) => b64(JSON.stringify({ v: s })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
};

describe("the contract's clear-text check", () => {
  for (const [encoding, leak] of Object.entries(LEAKS)) {
    it(`catches a store that writes the secrets as ${encoding}`, async () => {
      const m = createMemoryStore({ sealKey: SEAL_KEY });
      const leaked: string[] = [];
      const store = { ...m.store, putSecret: async (n: SecretName, v: string) => (leaked.push(leak(v)), m.store.putSecret(n, v)) };
      for (const [n, v] of Object.entries(CONTRACT_SECRETS)) await store.putSecret(n as SecretName, v);
      const dump = m.dump() + JSON.stringify(leaked);
      const leaks = clearTextLeaks(dump, CONTRACT_SECRETS);
      for (const name of Object.keys(CONTRACT_SECRETS)) expect(leaks.some((l) => l.startsWith(`${name} `)), name).toBe(true);
    });
  }

  it("each contract secret is a whole number of 3-byte groups", () => {
    for (const v of Object.values(CONTRACT_SECRETS)) expect(bytes(v).length % 3, v).toBe(0);
  });
});
