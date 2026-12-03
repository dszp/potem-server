import { describe, expect, it } from "vitest";
import { openAtRest, sealAtRest } from "./at-rest";

const KEY = "test-seal-key-not-real-0123456789abcdef";
const OTHER_KEY = "test-seal-key-not-real-fedcba9876543210";

describe("sealing at rest", () => {
  it("opens what it sealed", async () => {
    const sealed = await sealAtRest(KEY, "token", "test-token-not-real");
    expect(sealed).toMatch(/^v1:[A-Za-z0-9_-]+$/);
    expect(sealed).not.toContain("test-token-not-real");
    expect(await openAtRest(KEY, "token", sealed)).toBe("test-token-not-real");
  });

  it("uses a fresh nonce each time", async () => {
    expect(await sealAtRest(KEY, "token", "same")).not.toBe(await sealAtRest(KEY, "token", "same"));
  });

  it("a value sealed for one secret name doesn't open as another", async () => {
    const sealed = await sealAtRest(KEY, "token", "test-token-not-real");
    await expect(openAtRest(KEY, "credential", sealed)).rejects.toThrow();
  });

  it("another seal key doesn't open it", async () => {
    const sealed = await sealAtRest(KEY, "token", "test-token-not-real");
    await expect(openAtRest(OTHER_KEY, "token", sealed)).rejects.toThrow();
  });

  it("a tampered value doesn't open", async () => {
    const sealed = await sealAtRest(KEY, "token", "test-token-not-real");
    // A character inside a full base64 group, so the change reaches a byte.
    const i = 3 + 24;
    const tampered = sealed.slice(0, i) + (sealed[i] === "A" ? "B" : "A") + sealed.slice(i + 1);
    await expect(openAtRest(KEY, "token", tampered)).rejects.toThrow();
    await expect(openAtRest(KEY, "token", "v2:" + sealed.slice(3))).rejects.toThrow("sealed_value_unreadable");
  });
});
