// Sealing a secret to an adapter: how an app sends a secret (the Ninety token)
// through the server without the server being able to read it. The adapter
// publishes a P-256 public key with its settings; the app seals each secret
// to it, and only the adapter, holding the private key, opens it.
//
// ECIES from basic primitives, which WebCrypto, CryptoKit and node:crypto all
// have:
//   - public key: P-256, uncompressed 04‖X‖Y (65 bytes), base64url;
//   - per secret, a fresh ephemeral P-256 key; ECDH with the public key;
//   - HKDF-SHA256 to 32 bytes, salt = epk‖public_key (raw), info =
//     "potem-adapter-secret/v1|<adapter id>|<field id>|<settings rev>";
//   - AES-256-GCM, random 12-byte nonce, the info as additional data;
//   - envelope { v: 1, epk, nonce, ct }, ct = ciphertext‖tag, all base64url.
// The settings rev in the info means a sealed value opens only for the rev the
// app sealed it against. seal-vector.json (made by seal-vector.gen.ts on
// node:crypto) holds this code, the web client and potem-apple to the same bytes.
//
// Not the at-rest sealing of the adapter's own store (at-rest.ts).

import { fromBase64Url, toBase64Url } from "./base64url";

export interface SealedSecret {
  v: 1;
  epk: string;
  nonce: string;
  ct: string;
}

const enc = new TextEncoder();
const EC = { name: "ECDH", namedCurve: "P-256" } as const;

export interface KeyPair {
  privateKey: CryptoKey;
  publicKey: CryptoKey;
}

// ECDH's parameter is `public`; the Workers type definitions spell it
// `$public`, so neither host's types accept the other's literal. Both
// runtimes read `public`.
function ecdh(pub: CryptoKey): Parameters<typeof crypto.subtle.deriveBits>[0] {
  return { name: "ECDH", public: pub } as unknown as Parameters<typeof crypto.subtle.deriveBits>[0];
}

// A copy backed by a plain ArrayBuffer, which the WebCrypto types require.
const own = (u: Uint8Array) => new Uint8Array(u);

async function exportRaw(k: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array((await crypto.subtle.exportKey("raw", k)) as ArrayBuffer);
}
const POINT_LENGTH = 65;
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;

function unreadable(): Error {
  return new Error("sealed_secret_unreadable");
}

// "|" separates the parts, so the ids can't hold one.
function info(adapterId: string, fieldId: string, rev: number): string {
  const label = (s: string) => typeof s === "string" && s !== "" && !s.includes("|");
  if (!label(adapterId) || !label(fieldId) || !Number.isSafeInteger(rev) || rev < 0) throw new Error("sealed_secret_label_invalid");
  return `potem-adapter-secret/v1|${adapterId}|${fieldId}|${rev}`;
}

function point(raw: Uint8Array | null): raw is Uint8Array {
  return raw !== null && raw.length === POINT_LENGTH && raw[0] === 0x04;
}

async function aesKey(shared: ArrayBuffer, epk: Uint8Array, pubRaw: Uint8Array, label: string): Promise<CryptoKey> {
  const salt = new Uint8Array(epk.length + pubRaw.length);
  salt.set(epk);
  salt.set(pubRaw, epk.length);
  const ikm = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode(label) }, ikm, 256);
  return crypto.subtle.importKey("raw", bits, "AES-GCM", false, ["encrypt", "decrypt"]);
}

// Seals with a fresh ephemeral key, generated non-extractable (only its
// public half leaves WebCrypto), and a random nonce.
export async function sealSecret(pubRaw: Uint8Array, adapterId: string, fieldId: string, rev: number, plaintext: string): Promise<SealedSecret> {
  const ephemeral = (await crypto.subtle.generateKey(EC, false, ["deriveBits"])) as unknown as KeyPair;
  return sealWith(pubRaw, adapterId, fieldId, rev, plaintext, ephemeral, crypto.getRandomValues(new Uint8Array(NONCE_LENGTH)));
}

// The sealing itself, with the ephemeral key and nonce given. Only sealSecret
// and the test vector call it: a pinned key or nonce would let two seals share
// a key stream. seal.test.ts fails if any other source names it.
export async function sealWith(
  pubRaw: Uint8Array,
  adapterId: string,
  fieldId: string,
  rev: number,
  plaintext: string,
  ephemeral: KeyPair,
  nonceIn: Uint8Array,
): Promise<SealedSecret> {
  const label = info(adapterId, fieldId, rev);
  if (!point(pubRaw)) throw new Error("sealed_secret_bad_public_key");
  const nonce = own(nonceIn);
  if (nonce.length !== NONCE_LENGTH) throw new Error("sealed_secret_bad_nonce");
  const recipient = await crypto.subtle.importKey("raw", own(pubRaw), EC, false, []);
  const epk = await exportRaw(ephemeral.publicKey);
  const shared = await crypto.subtle.deriveBits(ecdh(recipient), ephemeral.privateKey, 256);
  const key = await aesKey(shared, epk, pubRaw, label);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: enc.encode(label) }, key, enc.encode(plaintext));
  return { v: 1, epk: toBase64Url(epk), nonce: toBase64Url(nonce), ct: toBase64Url(new Uint8Array(ct)) };
}

// Throws sealed_secret_unreadable for anything that doesn't open: another
// adapter, field or rev, a tampered or malformed envelope, another key.
export async function openSecret(
  priv: CryptoKey,
  pubRaw: Uint8Array,
  adapterId: string,
  fieldId: string,
  rev: number,
  s: SealedSecret,
): Promise<string> {
  const label = info(adapterId, fieldId, rev);
  if (typeof s !== "object" || s === null || s.v !== 1) throw unreadable();
  const epk = fromBase64Url(s.epk);
  const nonce = fromBase64Url(s.nonce);
  const ct = fromBase64Url(s.ct);
  if (!point(epk) || nonce === null || nonce.length !== NONCE_LENGTH || ct === null || ct.length < TAG_LENGTH) throw unreadable();
  try {
    const ephemeral = await crypto.subtle.importKey("raw", own(epk), EC, false, []);
    const shared = await crypto.subtle.deriveBits(ecdh(ephemeral), priv, 256);
    const key = await aesKey(shared, epk, pubRaw, label);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: own(nonce), additionalData: enc.encode(label) }, key, own(ct));
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(pt);
  } catch {
    throw unreadable();
  }
}

// The public key as the settings answer carries it: uncompressed, base64url.
export async function publicKeyRaw(pub: CryptoKey): Promise<string> {
  return toBase64Url(await exportRaw(pub));
}
