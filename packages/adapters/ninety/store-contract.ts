// The behaviour every AdapterStore must have, as a suite each host's store
// runs (the in-memory one here, the Durable Object and node:sqlite ones in
// their hosts). `dump` returns everything the store has written to its
// backing storage, as text, so the suite can check that no secret is there in
// clear.

import { describe, expect, it } from "vitest";
import { StaleSettings, UnreadableSecret, type AdapterStore, type SecretName, type Snapshot } from "./ports";
import { DEFAULT_SETTINGS } from "./settings";

export interface StoreUnderTest {
  store: AdapterStore;
  dump(): Promise<string>;
  // Replaces the stored value of a secret with one no seal key opens.
  corrupt(name: SecretName): Promise<void>;
}

const SECRET = "test-token-not-real-4f1c9e";

// One value per secret, each a whole number of 3-byte groups long, so its
// base64 has no padding and shows up unchanged inside any longer base64 run.
export const CONTRACT_SECRETS: Record<SecretName, string> = {
  token: "test-token-not-real-4f1c9e-0a7",
  credential: "pad_made-up-credential-not-real-7",
  private_key: '{"kty":"EC","d":"made-up-d-not-real-3"}',
};

// The encodings of each secret found in `dump`, as "<name> <encoding>": the
// raw text, as escaped inside JSON, hex in either case, and base64 and
// base64url of both the raw and the JSON-escaped text. A base64 run contains
// the secret's own base64 only when the secret starts on a 3-byte boundary of
// the encoded bytes, so each base64 form is taken at all three offsets: the
// characters every encoding of the secret at that offset shares, whatever
// bytes come before or after it.
export function clearTextLeaks(dump: string, secrets: Record<string, string>): string[] {
  const found: string[] = [];
  for (const [name, secret] of Object.entries(secrets)) {
    for (const [encoding, form] of Object.entries(encodings(secret))) {
      if (dump.includes(form)) found.push(`${name} ${encoding}`);
    }
  }
  return found;
}

function encodings(secret: string): Record<string, string> {
  const escaped = JSON.stringify(secret).slice(1, -1);
  const hex = [...new TextEncoder().encode(secret)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const out: Record<string, string> = { raw: secret, json: escaped, "hex lower": hex, "hex upper": hex.toUpperCase() };
  for (const [label, text] of [["", secret], [" json", escaped]] as const) {
    for (const offset of [0, 1, 2]) {
      const form = base64At(text, offset);
      out[`base64${label} offset ${offset}`] = form;
      out[`base64url${label} offset ${offset}`] = form.replace(/\+/g, "-").replace(/\//g, "_");
    }
  }
  return out;
}

// The base64 characters that encode only `text`'s bytes when they follow
// `offset` other bytes: encode offset zero bytes plus the text, drop the
// characters that cover the zero bytes (2 for one, 3 for two) and, when the
// text doesn't end on a group boundary, the last group, which depends on what
// follows.
function base64At(text: string, offset: number): string {
  const bytes = [...new Uint8Array(offset), ...new TextEncoder().encode(text)];
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  let form = btoa(bin).replace(/=+$/, "");
  form = form.slice([0, 2, 3][offset]);
  if (bytes.length % 3 !== 0) form = form.slice(0, -(bytes.length % 3 === 1 ? 2 : 3));
  return form;
}

function snapshot(id: string, counter = 0): Snapshot {
  const hashes = { title: "t", body: "b", due: "d", completed: "c", comments: "m" };
  return {
    id,
    kind: "todo",
    task_sid: "33333333-3333-4333-8333-333333333333",
    list_sid: "11111111-1111-4111-8111-111111111111",
    ninety: hashes,
    potem: { ...hashes },
    baseline_ms: {},
    counter,
    state: "live",
  };
}

export function storeContract(name: string, make: () => Promise<StoreUnderTest>): void {
  describe(`${name} store contract`, () => {
    it("starts with the default settings at rev 0", async () => {
      const { store } = await make();
      expect(await store.getSettings()).toEqual({ settings: DEFAULT_SETTINGS, rev: 0 });
    });

    it("saves settings at the current rev and moves the rev on", async () => {
      const { store } = await make();
      const next = { ...DEFAULT_SETTINGS, poll_minutes: 15 };
      expect(await store.putSettings(next, 0)).toBe(1);
      expect(await store.getSettings()).toEqual({ settings: next, rev: 1 });
    });

    it("two saves issued together at the same rev: exactly one wins, the other is StaleSettings", async () => {
      const { store } = await make();
      const results = await Promise.allSettled([
        store.putSettings({ ...DEFAULT_SETTINGS, poll_minutes: 15 }, 0),
        store.putSettings({ ...DEFAULT_SETTINGS, poll_minutes: 30 }, 0),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const lost = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      expect(lost).toHaveLength(1);
      expect(lost[0].reason).toBeInstanceOf(StaleSettings);
      expect((await store.getSettings()).rev).toBe(1);
    });

    it("refuses settings at another rev with StaleSettings and keeps the stored ones", async () => {
      const { store } = await make();
      await store.putSettings({ ...DEFAULT_SETTINGS, poll_minutes: 15 }, 0);
      await expect(store.putSettings({ ...DEFAULT_SETTINGS, poll_minutes: 30 }, 0)).rejects.toBeInstanceOf(StaleSettings);
      await expect(store.putSettings(DEFAULT_SETTINGS, 2)).rejects.toBeInstanceOf(StaleSettings);
      expect(await store.getSettings()).toEqual({ settings: { ...DEFAULT_SETTINGS, poll_minutes: 15 }, rev: 1 });
    });

    it("hands out copies, so a caller's edit doesn't change the store", async () => {
      const { store } = await make();
      const { settings } = await store.getSettings();
      settings.poll_minutes = 99;
      settings.teams["aaaaaaaaaaaaaaaaaaaaaaa1"] = { todos: null, rocks: null, milestones: "off" };
      expect((await store.getSettings()).settings).toEqual(DEFAULT_SETTINGS);
      const s = snapshot("todo-1");
      await store.putSnapshot(s);
      s.counter = 9;
      (await store.snapshot("todo-1"))!.potem.title = "changed";
      expect(await store.snapshot("todo-1")).toEqual(snapshot("todo-1"));
    });

    it("stores, replaces and deletes each secret", async () => {
      const { store } = await make();
      expect(await store.getSecret("token")).toBeNull();
      await store.putSecret("token", SECRET);
      await store.putSecret("credential", "pad_made-up-credential");
      expect(await store.getSecret("token")).toBe(SECRET);
      expect(await store.getSecret("credential")).toBe("pad_made-up-credential");
      expect(await store.getSecret("private_key")).toBeNull();
      await store.putSecret("token", "replacement-not-real");
      expect(await store.getSecret("token")).toBe("replacement-not-real");
      await store.deleteSecret("token");
      expect(await store.getSecret("token")).toBeNull();
      expect(await store.getSecret("credential")).toBe("pad_made-up-credential");
    });

    it("names a stored secret it can't open, apart from a missing one, and lets it be replaced or deleted", async () => {
      const { store, corrupt } = await make();
      for (const n of Object.keys(CONTRACT_SECRETS) as SecretName[]) {
        await store.putSecret(n, CONTRACT_SECRETS[n]);
        await corrupt(n);
        const err = await store.getSecret(n).then(() => null, (e: unknown) => e);
        expect(err, n).toBeInstanceOf(UnreadableSecret);
        expect((err as UnreadableSecret).secret).toBe(n);
        expect((err as Error).message).not.toContain(CONTRACT_SECRETS[n]);
        await store.putSecret(n, "replacement-not-real");
        expect(await store.getSecret(n), n).toBe("replacement-not-real");
        await corrupt(n);
        await store.deleteSecret(n);
        expect(await store.getSecret(n), n).toBeNull();
      }
    });

    it("never holds a secret in clear", async () => {
      const { store, dump } = await make();
      const before = await dump();
      for (const [n, v] of Object.entries(CONTRACT_SECRETS)) await store.putSecret(n as SecretName, v);
      const after = await dump();
      expect(after).not.toBe(before); // the secrets were written somewhere
      expect(clearTextLeaks(after, CONTRACT_SECRETS)).toEqual([]);
    });

    it("keeps snapshots by id", async () => {
      const { store } = await make();
      expect(await store.snapshot("todo-1")).toBeNull();
      await store.putSnapshot(snapshot("todo-1"));
      await store.putSnapshot(snapshot("rock-2"));
      await store.putSnapshot(snapshot("todo-1", 3));
      expect(await store.snapshot("todo-1")).toEqual(snapshot("todo-1", 3));
      expect((await store.snapshots()).map((s) => s.id).sort()).toEqual(["rock-2", "todo-1"]);
      await store.deleteSnapshot("rock-2");
      await store.deleteSnapshot("missing");
      expect((await store.snapshots()).map((s) => s.id)).toEqual(["todo-1"]);
    });

    it("keeps meta values by key", async () => {
      const { store } = await make();
      expect(await store.getMeta("cursor")).toBeNull();
      await store.putMeta("cursor", "c1");
      await store.putMeta("cursor", "c2");
      await store.putMeta("role", "member");
      expect(await store.getMeta("cursor")).toBe("c2");
      expect(await store.getMeta("role")).toBe("member");
    });

    it("wipe removes settings, secrets, snapshots and meta", async () => {
      const { store } = await make();
      await store.putSettings({ ...DEFAULT_SETTINGS, poll_minutes: 15 }, 0);
      for (const [n, v] of Object.entries(CONTRACT_SECRETS)) await store.putSecret(n as SecretName, v);
      await store.putSnapshot(snapshot("todo-1"));
      await store.putMeta("cursor", "c1");
      await store.wipe();
      expect(await store.getSettings()).toEqual({ settings: DEFAULT_SETTINGS, rev: 0 });
      for (const n of Object.keys(CONTRACT_SECRETS)) expect(await store.getSecret(n as SecretName), n).toBeNull();
      expect(await store.snapshots()).toEqual([]);
      expect(await store.getMeta("cursor")).toBeNull();
    });
  });
}
