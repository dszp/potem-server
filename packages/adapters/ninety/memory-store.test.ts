import { describe, expect, it } from "vitest";
import { createMemoryStore } from "./memory-store";
import { storeContract } from "./store-contract";

const SEAL_KEY = "test-seal-key-not-real-0123456789abcdef";

storeContract("in-memory", async () => {
  const m = createMemoryStore({ sealKey: SEAL_KEY });
  return { store: m.store, dump: async () => m.dump() };
});

describe("in-memory store", () => {
  it("refuses a missing or short seal key", () => {
    expect(() => createMemoryStore({ sealKey: "" })).toThrow("adapter_seal_key_invalid");
    expect(() => createMemoryStore({ sealKey: "short" })).toThrow("adapter_seal_key_invalid");
  });
});
