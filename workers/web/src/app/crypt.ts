// AES-GCM sealing for what the web app keeps in IndexedDB (idb-storage.ts).
// The key is the session's data_key from GET /bff/session, imported as a
// non-extractable CryptoKey: the stored CryptoKey can't be exported. (The
// data_key string itself reaches page script in every GET /bff/session answer
// while the session is live.) WebCrypto and the random source are parameters,
// so this file reads no globals and web-host.ts decides what to pass.
//
// Each ciphertext is bound to the record it is stored as: `record` (for
// idb-storage, "<store>:<key>") is the AES-GCM additional data, so a value
// moved to another record, or another store, fails to unseal.

export interface DataKey {
  key: CryptoKey;
  /** base64url SHA-256 of the raw key bytes: tells two sign-ins' keys apart without storing either. */
  fingerprint: string;
}

export interface Sealed {
  iv: Uint8Array;
  ct: ArrayBuffer;
}

const IV_BYTES = 12;
const KEY_BYTES = 32;

/** Unpadded base64url of 32 bytes is exactly 43 characters of this alphabet. */
const DATA_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function fromBase64Url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Imports the BFF's base64url data_key as a non-extractable AES-GCM key; fingerprint = base64url SHA-256 of the raw bytes. */
export async function importDataKey(subtle: SubtleCrypto, dataKey: string): Promise<DataKey> {
  if (!DATA_KEY_PATTERN.test(dataKey)) throw new TypeError("crypt: data_key is not base64url of 32 bytes");
  const raw = fromBase64Url(dataKey);
  // The 43rd character carries 4 unused bits; a key with them set would
  // decode to the same bytes as another string, so refuse it.
  if (raw.length !== KEY_BYTES || toBase64Url(raw) !== dataKey) {
    throw new TypeError("crypt: data_key is not base64url of 32 bytes");
  }
  try {
    const fingerprint = toBase64Url(new Uint8Array(await subtle.digest("SHA-256", raw)));
    const key = await subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
    return { key, fingerprint };
  } finally {
    // The string still holds the key; this only shortens the life of the copy we made.
    raw.fill(0);
  }
}

export async function seal(
  subtle: SubtleCrypto,
  key: CryptoKey,
  value: unknown,
  random: (n: number) => Uint8Array,
  /** The record the value is stored as; unseal must name the same one. */
  record: string,
): Promise<Sealed> {
  // Serialised before the first await, so a caller that changes `value` after
  // calling seal can't change what gets encrypted.
  const json = JSON.stringify(value) as string | undefined;
  if (json === undefined) throw new TypeError("crypt: value has no JSON form");
  const iv = new Uint8Array(random(IV_BYTES));
  if (iv.length !== IV_BYTES) throw new RangeError(`crypt: random returned ${iv.length} bytes, not ${IV_BYTES}`);
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(record) }, key, new TextEncoder().encode(json));
  return { iv, ct };
}

/** Rejects when the key is wrong, the ciphertext was altered, or it was sealed for another record. */
export async function unseal(subtle: SubtleCrypto, key: CryptoKey, s: Sealed, record: string): Promise<unknown> {
  const pt = await subtle.decrypt({ name: "AES-GCM", iv: new Uint8Array(s.iv), additionalData: new TextEncoder().encode(record) }, key, s.ct);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(pt));
}
