// The filesystem BlobStore the Node host uses: the same port as R2, over one
// directory. Keys come from server code but are checked as if they didn't.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync, rmSync, statSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fsBlobStore } from "../src/hosts/node/fs-blobs";

const id = (n: number) => n.toString(16).padStart(32, "0");
const text = async (o: { body: ReadableStream } | null) => (o ? new Response(o.body).text() : null);

let dir: string;
beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "potem-blobs-")), "blobs");
});
afterEach(() => {
  rmSync(join(dir, ".."), { recursive: true, force: true });
});

describe("fsBlobStore", () => {
  it("put/get/delete/list round-trip", async () => {
    const s = fsBlobStore(dir);
    const k = `attachments/${id(1)}`;
    expect(await s.get(k)).toBeNull();
    await s.put(k, new TextEncoder().encode("hello"), { httpMetadata: { contentType: "text/plain" } });
    const got = await s.get(k);
    expect(got?.size).toBe(5);
    expect(got?.httpMetadata?.contentType).toBe("text/plain");
    expect(await text(got)).toBe("hello");
    const listed = await s.list({ prefix: "attachments/" });
    expect(listed.objects.map((o) => o.key)).toEqual([k]);
    expect(listed.objects[0].uploaded).toBeInstanceOf(Date);
    expect(listed.truncated).toBe(false);
    await s.delete(k);
    expect(await s.get(k)).toBeNull();
    expect((await s.list({ prefix: "attachments/" })).objects).toEqual([]);
    await s.delete(k); // already gone: no error
    await s.delete([`theme-images/${id(2)}`]);
  });

  it("list pages with cursor and limit", async () => {
    const s = fsBlobStore(dir);
    for (const n of [3, 1, 2, 5, 4]) await s.put(`attachments/${id(n)}`, new Uint8Array([n]));
    await s.put(`theme-images/${id(9)}`, new Uint8Array([9]), { httpMetadata: { contentType: "image/png" } });
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await s.list({ prefix: "attachments/", cursor, limit: 2 });
      expect(page.objects.length).toBeLessThanOrEqual(2);
      seen.push(...page.objects.map((o) => o.key));
      cursor = page.truncated ? page.cursor : undefined;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual([1, 2, 3, 4, 5].map((n) => `attachments/${id(n)}`));
    // A sidecar is not an object.
    expect((await s.list({ prefix: "theme-images/" })).objects.map((o) => o.key)).toEqual([`theme-images/${id(9)}`]);
  });

  it("rejects a key with .. or a slash beyond the prefix", async () => {
    const s = fsBlobStore(dir);
    const bad = [
      "../x",
      `../${id(1)}`,
      `attachments/../${id(1)}`,
      `attachments/${id(1)}/x`,
      `attachments/a/${id(1)}`,
      `/attachments/${id(1)}`,
      `attachments//${id(1)}`,
      `attachments/${id(1)}.json`,
      `attachments/${id(1)}\0`,
      `Attachments/${id(1)}`,
      `attachments/${id(1).toUpperCase().replace(/[0]/g, "A")}`,
      `other/${id(1)}`,
      `attachments/${"a".repeat(65)}`,
      `attachments/`,
      `attachments/${id(1)} `,
      "attachments",
      "",
    ];
    for (const k of bad) {
      await expect(s.put(k, new Uint8Array([1])), `put ${JSON.stringify(k)}`).rejects.toThrow();
      await expect(s.get(k), `get ${JSON.stringify(k)}`).rejects.toThrow();
      await expect(s.delete(k), `delete ${JSON.stringify(k)}`).rejects.toThrow();
    }
    await expect(s.list({ prefix: "../" })).rejects.toThrow();
    await expect(s.list({ prefix: "attachments/../" })).rejects.toThrow();
    // A bad key in a batch deletes nothing.
    await s.put(`attachments/${id(1)}`, new Uint8Array([1]));
    await expect(s.delete([`attachments/${id(1)}`, "../x"])).rejects.toThrow();
    expect(await s.get(`attachments/${id(1)}`)).not.toBeNull();
    // Nothing was created outside dir.
    expect(readdirSync(join(dir, ".."))).toEqual(["blobs"]);
  });

  it("stores a dashed UUID sid, the form the apps send", async () => {
    const s = fsBlobStore(dir);
    const uuid = "3f2b8c1e-9d4a-4e7b-8a61-0c5d2e9f7a13";
    await s.put(`attachments/${uuid}`, new TextEncoder().encode("app bytes"), { httpMetadata: { contentType: "text/plain" } });
    expect(await text(await s.get(`attachments/${uuid}`))).toBe("app bytes");
    expect((await s.list({ prefix: "attachments/" })).objects.map((o) => o.key)).toEqual([`attachments/${uuid}`]);
    await s.delete(`attachments/${uuid}`);
    expect(await s.get(`attachments/${uuid}`)).toBeNull();
  });

  it("httpMetadata survives a reopen", async () => {
    const k = `theme-images/${id(7)}`;
    await fsBlobStore(dir).put(k, new Uint8Array([1, 2, 3]), { httpMetadata: { contentType: "image/png" } });
    const again = fsBlobStore(dir);
    expect((await again.get(k))?.httpMetadata?.contentType).toBe("image/png");
    // A put without metadata drops the old sidecar.
    await again.put(k, new Uint8Array([4]));
    expect((await fsBlobStore(dir).get(k))?.httpMetadata).toBeUndefined();
  });

  it("creates files 0600 and directories 0700, and leaves no temporary file", async () => {
    const s = fsBlobStore(dir);
    const k = `attachments/${id(1)}`;
    await s.put(k, new Uint8Array([1]), { httpMetadata: { contentType: "text/plain" } });
    const mode = (p: string) => statSync(p).mode & 0o777;
    expect(mode(dir)).toBe(0o700);
    expect(mode(join(dir, "attachments"))).toBe(0o700);
    expect(mode(join(dir, k))).toBe(0o600);
    expect(mode(join(dir, `${k}.json`))).toBe(0o600);
    expect(readdirSync(join(dir, "attachments")).sort()).toEqual([id(1), `${id(1)}.json`]);
  });

  it("overwrites with a put and serves the new bytes", async () => {
    const s = fsBlobStore(dir);
    const k = `attachments/${id(1)}`;
    await s.put(k, new TextEncoder().encode("one"));
    await s.put(k, new TextEncoder().encode("three"));
    expect(await text(await s.get(k))).toBe("three");
  });

  it("does not follow a symlink out of the directory", async () => {
    const s = fsBlobStore(dir);
    await s.put(`attachments/${id(1)}`, new Uint8Array([1]));
    const outside = join(dir, "..", "outside");
    await s.put(`theme-images/${id(2)}`, new Uint8Array([2]));
    rmSync(join(dir, `theme-images/${id(2)}`));
    symlinkSync(outside, join(dir, `theme-images/${id(2)}`));
    await s.put(`theme-images/${id(2)}`, new TextEncoder().encode("x")).catch(() => {});
    expect(existsSync(outside)).toBe(false);
  });
});
