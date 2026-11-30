import { describe, expect, it } from "vitest";
import { importDataKey, seal, unseal } from "./crypt";
import { DATA_KEY as FAKE_DATA_KEY } from "./dev/fake-bff.ts";

const subtle = crypto.subtle;
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));

// base64url of the bytes 0..31; FINGERPRINT is base64url SHA-256 of those bytes,
// computed outside this code (Node's createHash).
const DATA_KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const FINGERPRINT = "Yw3NKWbEM2aRElRIu7JbT_QSpJxzLbLIq8G4WBvXEN0";
const OTHER_KEY = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";

describe("crypt", () => {
  it("seal then unseal returns an equal value", async () => {
    const { key } = await importDataKey(subtle, DATA_KEY);
    const value = { title: "Buy milk", n: 3, nested: { done: false, tags: ["a", "b"] }, none: null };
    expect(await unseal(subtle, key, await seal(subtle, key, value, random, "rows:task:t1"), "rows:task:t1")).toEqual(value);
  });

  it("a ciphertext sealed for one record fails to unseal as another", async () => {
    const { key } = await importDataKey(subtle, DATA_KEY);
    const s = await seal(subtle, key, "secret", random, "rows:task:t1");
    await expect(unseal(subtle, key, s, "rows:task:t2")).rejects.toThrow();
    await expect(unseal(subtle, key, s, "meta:task:t1")).rejects.toThrow();
    expect(await unseal(subtle, key, s, "rows:task:t1")).toBe("secret");
  });

  it("two seals of one value differ: each gets a fresh 12-byte IV", async () => {
    const { key } = await importDataKey(subtle, DATA_KEY);
    const a = await seal(subtle, key, "same", random, "r");
    const b = await seal(subtle, key, "same", random, "r");
    expect(a.iv).toHaveLength(12);
    expect(b.iv).toHaveLength(12);
    expect([...a.iv]).not.toEqual([...b.iv]);
    expect([...new Uint8Array(a.ct)]).not.toEqual([...new Uint8Array(b.ct)]);
  });

  it("unseal with another key rejects", async () => {
    const { key } = await importDataKey(subtle, DATA_KEY);
    const { key: other } = await importDataKey(subtle, OTHER_KEY);
    await expect(unseal(subtle, other, await seal(subtle, key, "secret", random, "r"), "r")).rejects.toThrow();
  });

  it("unseal of an altered ciphertext byte rejects", async () => {
    const { key } = await importDataKey(subtle, DATA_KEY);
    const s = await seal(subtle, key, "secret", random, "r");
    const ct = new Uint8Array(s.ct.slice(0));
    ct[0] = ct[0]! ^ 1;
    await expect(unseal(subtle, key, { iv: s.iv, ct: ct.buffer }, "r")).rejects.toThrow();
  });

  it("unseal with an altered IV rejects", async () => {
    const { key } = await importDataKey(subtle, DATA_KEY);
    const s = await seal(subtle, key, "secret", random, "r");
    const iv = new Uint8Array(s.iv);
    iv[0] = iv[0]! ^ 1;
    await expect(unseal(subtle, key, { iv, ct: s.ct }, "r")).rejects.toThrow();
  });

  it("the imported key is not extractable and only encrypts and decrypts", async () => {
    const { key } = await importDataKey(subtle, DATA_KEY);
    expect(key.extractable).toBe(false);
    expect([...key.usages].sort()).toEqual(["decrypt", "encrypt"]);
    expect(key.algorithm.name).toBe("AES-GCM");
    await expect(subtle.exportKey("raw", key)).rejects.toThrow();
  });

  it("the fingerprint is base64url SHA-256 of the raw key bytes", async () => {
    expect((await importDataKey(subtle, DATA_KEY)).fingerprint).toBe(FINGERPRINT);
  });

  it("refuses a data_key that is not base64url of 32 bytes", async () => {
    for (const bad of ["", "AAAA", `${DATA_KEY}A`, `${DATA_KEY.slice(0, -1)}=`, `${DATA_KEY.slice(0, -1)}+`]) {
      await expect(importDataKey(subtle, bad), JSON.stringify(bad)).rejects.toThrow();
    }
  });

  it("seal refuses a random function that returns the wrong length", async () => {
    const { key } = await importDataKey(subtle, DATA_KEY);
    await expect(seal(subtle, key, "x", (n) => new Uint8Array(n - 1), "r")).rejects.toThrow();
  });

  it("seal refuses a value JSON can't carry", async () => {
    const { key } = await importDataKey(subtle, DATA_KEY);
    await expect(seal(subtle, key, undefined, random, "r")).rejects.toThrow();
  });
});

describe("the fake BFF's data_key", () => {
  it("imports, so pnpm run web:dev opens encrypted storage as a real sign-in does", async () => {
    await expect(importDataKey(crypto.subtle, FAKE_DATA_KEY)).resolves.toMatchObject({ fingerprint: expect.any(String) });
  });
});
