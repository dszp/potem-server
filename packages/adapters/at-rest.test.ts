import { describe, expect, it } from "vitest";
import { checkSealKey, openAtRest, sealAtRest, SealKeyError } from "./at-rest";

const KEY = "test-seal-key-not-real-0123456789abcdef";
const OTHER_KEY = "test-seal-key-not-real-fedcba9876543210";

describe("sealing at rest", () => {
  it("opens what it sealed", async () => {
    const sealed = await sealAtRest(KEY, "ninety", "token", "test-token-not-real");
    expect(sealed).toMatch(/^v1:[A-Za-z0-9_-]+$/);
    expect(sealed).not.toContain("test-token-not-real");
    expect(await openAtRest(KEY, "ninety", "token", sealed)).toBe("test-token-not-real");
  });

  it("uses a fresh nonce each time", async () => {
    expect(await sealAtRest(KEY, "ninety", "token", "same")).not.toBe(await sealAtRest(KEY, "ninety", "token", "same"));
  });

  it("a value sealed for one secret name doesn't open as another", async () => {
    const sealed = await sealAtRest(KEY, "ninety", "token", "test-token-not-real");
    await expect(openAtRest(KEY, "ninety", "credential", sealed)).rejects.toThrow();
  });

  it("another seal key doesn't open it", async () => {
    const sealed = await sealAtRest(KEY, "ninety", "token", "test-token-not-real");
    await expect(openAtRest(OTHER_KEY, "ninety", "token", sealed)).rejects.toThrow();
  });

  it("a tampered value doesn't open", async () => {
    const sealed = await sealAtRest(KEY, "ninety", "token", "test-token-not-real");
    // A character inside a full base64 group, so the change reaches a byte.
    const i = 3 + 24;
    const tampered = sealed.slice(0, i) + (sealed[i] === "A" ? "B" : "A") + sealed.slice(i + 1);
    await expect(openAtRest(KEY, "ninety", "token", tampered)).rejects.toThrow();
    await expect(openAtRest(KEY, "ninety", "token", "v2:" + sealed.slice(3))).rejects.toThrow("sealed_value_unreadable");
  });

  it("a value sealed for one adapter's secret doesn't open as another adapter's", async () => {
    const sealed = await sealAtRest(KEY, "ninety", "token", "test-token-not-real");
    await expect(openAtRest(KEY, "other", "token", sealed)).rejects.toThrow();
  });

  it("refuses an adapter id or secret name containing |", async () => {
    await expect(sealAtRest(KEY, "nin|ety", "token", "x")).rejects.toThrow("adapter_seal_label_invalid");
    await expect(sealAtRest(KEY, "ninety", "to|ken", "x")).rejects.toThrow("adapter_seal_label_invalid");
    await expect(openAtRest(KEY, "ninety|token", "x", "v1:AAAA")).rejects.toThrow("adapter_seal_label_invalid");
  });

  it("malformed base64url is unreadable", async () => {
    for (const bad of ["v1:A", "v1:AAAAA", "v1:****", "v1:" + "A".repeat(41)]) {
      await expect(openAtRest(KEY, "ninety", "token", bad), bad).rejects.toThrow("sealed_value_unreadable");
    }
  });
});

describe("checkSealKey", () => {
  it("refuses a short key with a SealKeyError, so a log of the error's name says why", () => {
    for (const bad of ["", "short", undefined as unknown as string]) {
      try {
        checkSealKey(bad);
        throw new Error("expected a refusal");
      } catch (e) {
        expect(e).toBeInstanceOf(SealKeyError);
        expect((e as Error).name).toBe("SealKeyError");
        expect((e as Error).message).toBe("adapter_seal_key_invalid");
      }
    }
    expect(() => checkSealKey(KEY)).not.toThrow();
  });
});
