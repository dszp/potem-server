// Seals a secret to an adapter's public key (Host.sealSecret, web side): the
// Ninety token goes through the server without the server being able to read
// it. A second implementation of packages/adapters/seal.ts on WebCrypto,
// held to the same bytes by packages/adapters/seal-vector.json and by opening
// its output with the adapter's own openSecret (adapter-seal.test.ts).
//
// Scheme: ephemeral P-256 key; ECDH with the adapter's public key (uncompressed
// 04‖X‖Y, base64url); HKDF-SHA256 to 32 bytes, salt = epk‖public key, info =
// "potem-adapter-secret/v1|<adapter id>|<field id>|<settings rev>"; AES-256-GCM
// with a random 12-byte nonce and the info as additional data. Envelope
// { v: 1, epk, nonce, ct }, ct = ciphertext‖tag, all base64url.
//
// Failures throw an Error whose message is one of the codes below, never a
// DOMException, so the UI can map them without showing a platform message.

import type { SealedSecret } from "@potem/adapters/seal";

export type SealErrorCode = "sealed_secret_bad_public_key" | "sealed_secret_label_invalid" | "sealed_secret_failed";

const EC = { name: "ECDH", namedCurve: "P-256" } as const;
const POINT_LENGTH = 65;
const NONCE_LENGTH = 12;
const enc = new TextEncoder();

const fail = (code: SealErrorCode): Error => new Error(code);

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** null when `s` isn't unpadded base64url. */
function fromBase64Url(s: string): Uint8Array | null {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return null;
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

// "|" separates the parts of the info, so the ids can't hold one.
function infoFor(adapterId: string, fieldId: string, rev: number): string {
  const ok = (s: unknown) => typeof s === "string" && s !== "" && !s.includes("|");
  if (!ok(adapterId) || !ok(fieldId) || !Number.isSafeInteger(rev) || rev < 0) throw fail("sealed_secret_label_invalid");
  return `potem-adapter-secret/v1|${adapterId}|${fieldId}|${rev}`;
}

export async function sealSecret(
  publicKey: string,
  adapterId: string,
  fieldId: string,
  rev: number,
  plaintext: string,
): Promise<SealedSecret> {
  const info = infoFor(adapterId, fieldId, rev);
  const pubRaw = fromBase64Url(publicKey);
  if (pubRaw === null || pubRaw.length !== POINT_LENGTH || pubRaw[0] !== 0x04) throw fail("sealed_secret_bad_public_key");
  let recipient: CryptoKey;
  try {
    recipient = await crypto.subtle.importKey("raw", new Uint8Array(pubRaw), EC, false, []);
  } catch {
    // Not a point on the curve.
    throw fail("sealed_secret_bad_public_key");
  }
  try {
    const ephemeral = (await crypto.subtle.generateKey(EC, false, ["deriveBits"])) as CryptoKeyPair;
    const epk = new Uint8Array((await crypto.subtle.exportKey("raw", ephemeral.publicKey)) as ArrayBuffer);
    const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: recipient }, ephemeral.privateKey, 256);
    const salt = new Uint8Array(epk.length + pubRaw.length);
    salt.set(epk);
    salt.set(pubRaw, epk.length);
    const ikm = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: enc.encode(info) }, ikm, 256);
    const key = await crypto.subtle.importKey("raw", bits, "AES-GCM", false, ["encrypt"]);
    const nonce = crypto.getRandomValues(new Uint8Array(NONCE_LENGTH));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: enc.encode(info) }, key, enc.encode(plaintext));
    return { v: 1, epk: toBase64Url(epk), nonce: toBase64Url(nonce), ct: toBase64Url(new Uint8Array(ct)) };
  } catch {
    throw fail("sealed_secret_failed");
  }
}
