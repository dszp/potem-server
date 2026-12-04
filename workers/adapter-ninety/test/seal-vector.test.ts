import { describe, expect, it } from "vitest";
import vector from "@potem/adapters/seal-vector.json";
import { fromBase64Url } from "@potem/adapters/base64url";
import { openSecret, type SealedSecret } from "@potem/adapters/seal";

// The vector is made by node:crypto (seal-vector.gen.ts); this opens it with
// the code the adapter runs, on workerd's WebCrypto, so the two agree.
describe("the shared seal vector, in workerd", () => {
  const ecdh = { name: "ECDH", namedCurve: "P-256" } as const;

  it("opens to the plaintext with the adapter's own openSecret", async () => {
    const priv = await crypto.subtle.importKey("jwk", vector.recipient_private_jwk, ecdh, false, ["deriveBits"]);
    const pub = fromBase64Url(vector.public_key);
    if (!pub) throw new Error("public key unreadable");
    expect(await openSecret(priv, pub, vector.adapter_id, vector.field_id, vector.rev, vector.envelope as SealedSecret)).toBe(vector.plaintext);
  });

  it("does not open under another rev (the rev is in the additional data)", async () => {
    const priv = await crypto.subtle.importKey("jwk", vector.recipient_private_jwk, ecdh, false, ["deriveBits"]);
    const pub = fromBase64Url(vector.public_key)!;
    await expect(openSecret(priv, pub, vector.adapter_id, vector.field_id, vector.rev + 1, vector.envelope as SealedSecret)).rejects.toThrow();
  });
});
