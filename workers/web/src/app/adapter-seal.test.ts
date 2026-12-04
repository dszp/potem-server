import { openSecret } from "@potem/adapters/seal";
import vector from "@potem/adapters/seal-vector.json";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sealSecret } from "./adapter-seal.ts";

const EC = { name: "ECDH", namedCurve: "P-256" } as const;
const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const fromB64u = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));
const V = vector;

afterEach(() => vi.restoreAllMocks());

/** Makes the next seal use the vector's ephemeral key and nonce, which sealSecret otherwise draws at random. */
async function pinVectorRandomness() {
  const { d: _d, ...pub } = V.ephemeral_private_jwk;
  const privateKey = await crypto.subtle.importKey("jwk", V.ephemeral_private_jwk, EC, false, ["deriveBits"]);
  const publicKey = await crypto.subtle.importKey("jwk", pub, EC, true, []);
  vi.spyOn(crypto.subtle, "generateKey").mockResolvedValue({ privateKey, publicKey } as CryptoKeyPair);
  vi.spyOn(crypto, "getRandomValues").mockImplementation(((a: Uint8Array) => {
    a.set(fromB64u(V.envelope.nonce));
    return a;
  }) as typeof crypto.getRandomValues);
}

async function recipient() {
  const pair = (await crypto.subtle.generateKey(EC, true, ["deriveBits"])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  return { priv: pair.privateKey, raw, pub: b64u(raw) };
}

describe("sealSecret", () => {
  it("reproduces packages/adapters/seal-vector.json byte for byte", async () => {
    await pinVectorRandomness();
    const sealed = await sealSecret(V.public_key, V.adapter_id, V.field_id, V.rev, V.plaintext);
    expect(sealed).toEqual(V.envelope);
  });

  it("opens with the adapter's openSecret, the vector's recipient key", async () => {
    const priv = await crypto.subtle.importKey("jwk", V.recipient_private_jwk, EC, false, ["deriveBits"]);
    const sealed = await sealSecret(V.public_key, V.adapter_id, V.field_id, V.rev, V.plaintext);
    expect(sealed.v).toBe(1);
    expect(await openSecret(priv, fromB64u(V.public_key), V.adapter_id, V.field_id, V.rev, sealed)).toBe(V.plaintext);
  });

  it("seals randomly: two seals of one value differ", async () => {
    const a = await sealSecret(V.public_key, "ninety", "token", 1, "x");
    const b = await sealSecret(V.public_key, "ninety", "token", 1, "x");
    expect(a.epk).not.toBe(b.epk);
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.ct).not.toBe(b.ct);
  });

  it("round-trips non-ASCII text", async () => {
    const r = await recipient();
    const s = await sealSecret(r.pub, "ninety", "token", 0, "tökén ✓ 日本");
    expect(await openSecret(r.priv, r.raw, "ninety", "token", 0, s)).toBe("tökén ✓ 日本");
  });

  it("binds the rev", async () => {
    const r = await recipient();
    const s = await sealSecret(r.pub, "ninety", "token", 3, "secret");
    expect(await openSecret(r.priv, r.raw, "ninety", "token", 3, s)).toBe("secret");
    await expect(openSecret(r.priv, r.raw, "ninety", "token", 4, s)).rejects.toThrow("sealed_secret_unreadable");
  });

  it("binds the field id", async () => {
    const r = await recipient();
    const s = await sealSecret(r.pub, "ninety", "token", 3, "secret");
    await expect(openSecret(r.priv, r.raw, "ninety", "other", 3, s)).rejects.toThrow("sealed_secret_unreadable");
  });

  it("binds the adapter id", async () => {
    const r = await recipient();
    const s = await sealSecret(r.pub, "ninety", "token", 3, "secret");
    await expect(openSecret(r.priv, r.raw, "another", "token", 3, s)).rejects.toThrow("sealed_secret_unreadable");
  });

  describe("a bad public key", () => {
    const point = fromB64u(V.public_key);
    const offCurve = new Uint8Array(point);
    offCurve[64] ^= 1;
    const cases: [string, string][] = [
      ["empty", ""],
      ["not base64url", "not base64!"],
      ["padded", V.public_key + "="],
      ["too short", b64u(point.subarray(0, 64))],
      ["too long", b64u(new Uint8Array([...point, 0]))],
      ["a compressed point's prefix", b64u(new Uint8Array([0x02, ...point.subarray(1)]))],
      ["a point off the curve", b64u(offCurve)],
    ];
    for (const [label, key] of cases) {
      it(`${label} is rejected with a coded error, not a DOMException`, async () => {
        const err = await sealSecret(key, "ninety", "token", 1, "x").catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        expect(err).not.toBeInstanceOf(DOMException);
        expect((err as Error).message).toBe("sealed_secret_bad_public_key");
      });
    }
  });

  describe("bad labels", () => {
    const cases: [string, string, string, number][] = [
      ["an empty adapter id", "", "token", 1],
      ["an empty field id", "ninety", "", 1],
      ["a | in the adapter id", "a|b", "token", 1],
      ["a | in the field id", "ninety", "t|k", 1],
      ["a negative rev", "ninety", "token", -1],
      ["a fractional rev", "ninety", "token", 1.5],
    ];
    for (const [label, a, f, rev] of cases) {
      it(`${label} is rejected`, async () => {
        await expect(sealSecret(V.public_key, a, f, rev, "x")).rejects.toThrow("sealed_secret_label_invalid");
      });
    }
  });
});
