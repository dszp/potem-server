// Sealing an adapter's secrets at rest, under the host secret ADAPTER_SEAL_KEY
// (a Worker secret on Cloudflare, an environment variable on Node). Each
// adapter's secret gets its own key, HKDF-derived with its own `info`
// (adapter id and secret name), as packages/core/auth/crypto.ts derives the
// server's keys; the same string is the AES-GCM additional data, so a value
// moved to another name or adapter doesn't open.
// Someone who can read the adapter's tables still needs the host secret.
//
// This is not the sealing the apps use to send a secret to the adapter
// (seal.ts, ECIES to the adapter's public key).

const enc = new TextEncoder();
const SALT = enc.encode("potem-adapter-store");
const PREFIX = "v1:";
// A seal key shorter than this is refused rather than used.
export const SEAL_KEY_MIN_LENGTH = 32;

export function checkSealKey(sealKey: string): void {
  if (typeof sealKey !== "string" || sealKey.length < SEAL_KEY_MIN_LENGTH) throw new Error("adapter_seal_key_invalid");
}

// "|" separates the parts, so neither part may hold one.
function info(adapterId: string, name: string): string {
  if (adapterId === "" || name === "" || adapterId.includes("|") || name.includes("|")) throw new Error("adapter_seal_label_invalid");
  return `potem-adapter-store/v1|${adapterId}|${name}`;
}

async function key(sealKey: string, label: string): Promise<CryptoKey> {
  checkSealKey(sealKey);
  const ikm = await crypto.subtle.importKey("raw", enc.encode(sealKey), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: SALT, info: enc.encode(label) }, ikm, 256);
  return crypto.subtle.importKey("raw", bits, "AES-GCM", false, ["encrypt", "decrypt"]);
}

// AES-256-GCM, random 12-byte nonce, stored as "v1:" + base64url(nonce ‖ ciphertext ‖ tag).
export async function sealAtRest(sealKey: string, adapterId: string, name: string, plaintext: string): Promise<string> {
  const label = info(adapterId, name);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(label) }, await key(sealKey, label), enc.encode(plaintext)),
  );
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return PREFIX + toBase64Url(out);
}

// Throws on a tampered value, another adapter or name, or another seal key.
export async function openAtRest(sealKey: string, adapterId: string, name: string, sealed: string): Promise<string> {
  const label = info(adapterId, name);
  if (!sealed.startsWith(PREFIX)) throw new Error("sealed_value_unreadable");
  const raw = fromBase64Url(sealed.slice(PREFIX.length));
  if (raw.length < 12 + 16) throw new Error("sealed_value_unreadable");
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: raw.slice(0, 12), additionalData: enc.encode(label) },
    await key(sealKey, label),
    raw.slice(12),
  );
  return new TextDecoder().decode(pt);
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("sealed_value_unreadable");
  let bin: string;
  try {
    bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  } catch {
    throw new Error("sealed_value_unreadable");
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
