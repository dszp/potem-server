import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import vector from "./seal-vector.json";
import { buildVector } from "./seal-vector.gen";
import { openSecret, publicKeyRaw, sealSecret, sealWith, type KeyPair, type SealedSecret } from "./seal";

type Jwk = { kty: string; crv: string; x: string; y: string; d?: string };

const fromB64url = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));
const pubRaw = fromB64url(vector.public_key);
const { adapter_id, field_id, rev, plaintext } = vector;
const envelope = vector.envelope as SealedSecret;

const importPrivate = (jwk: Jwk) => crypto.subtle.importKey("jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
async function importPair(jwk: Jwk): Promise<KeyPair> {
  const { d: _d, ...pub } = jwk;
  return {
    privateKey: await importPrivate(jwk),
    publicKey: await crypto.subtle.importKey("jwk", pub, { name: "ECDH", namedCurve: "P-256" }, true, []),
  };
}
const recipient = () => importPrivate(vector.recipient_private_jwk);

describe("sealing a secret to an adapter", () => {
  it("seal-vector.json is what its node:crypto generator produces", () => {
    expect(buildVector()).toEqual(vector);
  });

  it("publicKeyRaw gives the vector's public key", async () => {
    const pair = await importPair(vector.recipient_private_jwk);
    expect(await publicKeyRaw(pair.publicKey)).toBe(vector.public_key);
  });

  it("opens the shared vector", async () => {
    expect(await openSecret(await recipient(), pubRaw, adapter_id, field_id, rev, envelope)).toBe(plaintext);
  });

  it("WebCrypto sealSecret reproduces the node:crypto vector bytes", async () => {
    const ephemeral = await importPair(vector.ephemeral_private_jwk);
    const sealed = await sealWith(pubRaw, adapter_id, field_id, rev, plaintext, ephemeral, fromB64url(envelope.nonce));
    expect(sealed).toEqual(envelope);
  });

  it("round-trips with a fresh ephemeral key and nonce", async () => {
    const a = await sealSecret(pubRaw, adapter_id, field_id, rev, "another-token-not-real");
    const b = await sealSecret(pubRaw, adapter_id, field_id, rev, "another-token-not-real");
    expect(a.epk).not.toBe(b.epk);
    expect(a.nonce).not.toBe(b.nonce);
    expect(await openSecret(await recipient(), pubRaw, adapter_id, field_id, rev, a)).toBe("another-token-not-real");
  });

  it("a different field id fails to open", async () => {
    await expect(openSecret(await recipient(), pubRaw, adapter_id, "credential", rev, envelope)).rejects.toThrow("sealed_secret_unreadable");
  });

  it("a different rev fails to open", async () => {
    await expect(openSecret(await recipient(), pubRaw, adapter_id, field_id, rev + 1, envelope)).rejects.toThrow("sealed_secret_unreadable");
  });

  it("a different adapter id fails to open", async () => {
    await expect(openSecret(await recipient(), pubRaw, "other", field_id, rev, envelope)).rejects.toThrow("sealed_secret_unreadable");
  });

  it("a tampered ct fails", async () => {
    const ct = fromB64url(envelope.ct);
    ct[0] ^= 1;
    const tampered = { ...envelope, ct: Buffer.from(ct).toString("base64url") };
    await expect(openSecret(await recipient(), pubRaw, adapter_id, field_id, rev, tampered)).rejects.toThrow("sealed_secret_unreadable");
  });

  it("rejects v other than 1", async () => {
    for (const v of [0, 2, "1", undefined]) {
      const s = { ...envelope, v } as unknown as SealedSecret;
      await expect(openSecret(await recipient(), pubRaw, adapter_id, field_id, rev, s), String(v)).rejects.toThrow("sealed_secret_unreadable");
    }
  });

  it("rejects a malformed envelope", async () => {
    const bad: unknown[] = [
      null,
      "x",
      { ...envelope, epk: envelope.epk.slice(4) },
      { ...envelope, nonce: "AAAA" },
      { ...envelope, ct: "AAAA" },
      { ...envelope, ct: "not base64url!" },
      { ...envelope, epk: 7 },
      // 65 bytes in the uncompressed form, but not a point on P-256.
      { ...envelope, epk: Buffer.from([4, ...new Array(64).fill(7)]).toString("base64url") },
    ];
    for (const s of bad) {
      await expect(openSecret(await recipient(), pubRaw, adapter_id, field_id, rev, s as SealedSecret), JSON.stringify(s)).rejects.toThrow("sealed_secret_unreadable");
    }
  });

  it("refuses an id containing |, and a rev that isn't a non-negative integer", async () => {
    await expect(sealSecret(pubRaw, "nin|ety", field_id, rev, "x")).rejects.toThrow("sealed_secret_label_invalid");
    await expect(sealSecret(pubRaw, adapter_id, "to|ken", rev, "x")).rejects.toThrow("sealed_secret_label_invalid");
    await expect(sealSecret(pubRaw, adapter_id, field_id, -1, "x")).rejects.toThrow("sealed_secret_label_invalid");
    await expect(sealSecret(pubRaw, adapter_id, field_id, 1.5, "x")).rejects.toThrow("sealed_secret_label_invalid");
  });

  it("refuses a public key that isn't 65 bytes uncompressed", async () => {
    await expect(sealSecret(pubRaw.slice(1), adapter_id, field_id, rev, "x")).rejects.toThrow();
  });

  it("sealSecret makes a non-extractable ephemeral key and can't be pinned", async () => {
    const spy = vi.spyOn(crypto.subtle, "generateKey");
    try {
      const ephemeral = await importPair(vector.ephemeral_private_jwk);
      const pinned = { ephemeral, nonce: fromB64url(envelope.nonce) };
      const sealed = await (sealSecret as (...a: unknown[]) => Promise<SealedSecret>)(pubRaw, adapter_id, field_id, rev, plaintext, pinned);
      expect(sealed.epk).not.toBe(envelope.epk);
      expect(sealed.nonce).not.toBe(envelope.nonce);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][1]).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("only seal.ts and tests name sealWith", () => {
    const root = new URL("../../", import.meta.url).pathname;
    const skip = new Set(["node_modules", ".git", "dist", ".wrangler", "deployments", ".superpowers"]);
    const found: string[] = [];
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (skip.has(e.name)) continue;
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(p) && !p.endsWith(".test.ts") && !p.endsWith("packages/adapters/seal.ts") && readFileSync(p, "utf8").includes("sealWith")) found.push(p);
      }
    };
    walk(root);
    expect(found).toEqual([]);
  });
});
