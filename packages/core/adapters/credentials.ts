// Adapter credentials: a bearer token an adapter presents to the server's
// adapter entry. Only its SHA-256 is stored (adapter_credentials.hash), so a
// copy of the database can't be replayed as a credential. WebCrypto only, so
// both hosts run it.

export const CREDENTIAL_PREFIX = "pad_";
// "pad_" + 32 bytes base64url (43 characters, no padding).
const CREDENTIAL_SHAPE = /^pad_[A-Za-z0-9_-]{43}$/;
// Lowercase hex SHA-256; commit refuses anything else so a raw token can't be stored by mistake.
const HASH_SHAPE = /^[0-9a-f]{64}$/;

export function isCredentialHash(v: unknown): v is string {
  return typeof v === "string" && HASH_SHAPE.test(v);
}

export function looksLikeCredential(v: string): boolean {
  return CREDENTIAL_SHAPE.test(v);
}

function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function hashCredential(token: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function newCredential(): Promise<{ token: string; hash: string }> {
  const token = CREDENTIAL_PREFIX + base64url(crypto.getRandomValues(new Uint8Array(32)));
  return { token, hash: await hashCredential(token) };
}

// Compares two hashes without an early exit, so the time taken doesn't reveal
// how much of a stored hash a guess matched.
export function hashesEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
