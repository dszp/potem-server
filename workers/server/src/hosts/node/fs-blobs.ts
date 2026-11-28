import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import type { BlobStore } from "@potem/core/ports";

// The blob store (docs/SYNC-API.md section 4.9) over one directory, for the
// Node host: attachments/<sid> and theme-images/<id> become files of that name,
// and a key's httpMetadata sits in a <name>.json sidecar beside it.
//
// Keys are built from sids and content hashes by server code, but every key is
// checked as if it came from a request: exactly "<attachments|theme-images>/<id>"
// with an id of 1 to 64 of [0-9a-z-] (a 32-hex index sid or a theme image hash,
// or the 36-character dashed UUID the apps send), so a key can't carry a dot, a
// separator or a NUL, and no path leaves `dir`. Files are
// 0600 and directories 0700 whatever the process umask; a put writes a
// temporary file and renames it into place, so a reader never sees half a file.
const KEY = /^(attachments|theme-images)\/([0-9a-z-]{1,64})$/;
const PREFIX = /^(attachments|theme-images)\/$/;
const ID = /^[0-9a-z-]{1,64}$/;
const DEFAULT_LIMIT = 1000;

function parseKey(key: string): { folder: string; id: string } {
  const m = KEY.exec(key);
  if (!m) throw new Error("invalid blob key");
  return { folder: m[1], id: m[2] };
}

const isMissing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";

export function fsBlobStore(dir: string): BlobStore {
  const pathOf = (folder: string, id: string) => join(dir, folder, id);

  // Creates `target` and any missing parent under it as 0700.
  async function ensureDir(target: string): Promise<void> {
    await mkdir(target, { recursive: true, mode: 0o700 });
    // mkdir's mode is cut by the umask and applies only to what it creates.
    await chmod(dir, 0o700);
    if (target !== dir) await chmod(target, 0o700);
  }

  async function writeAtomic(path: string, data: Uint8Array | string): Promise<void> {
    const tmp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      // wx: never write through an existing file or a planted symlink.
      await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
      await rename(tmp, path);
    } catch (e) {
      await unlink(tmp).catch(() => {});
      throw e;
    }
  }

  const removeFile = (path: string) =>
    unlink(path).catch((e: unknown) => {
      if (!isMissing(e)) throw e;
    });

  return {
    async get(key) {
      const { folder, id } = parseKey(key);
      const path = pathOf(folder, id);
      let handle;
      try {
        handle = await open(path, "r");
      } catch (e) {
        if (isMissing(e)) return null;
        throw e;
      }
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          await handle.close();
          return null;
        }
        let contentType: string | undefined;
        try {
          const meta = JSON.parse(await readFile(`${path}.json`, "utf8")) as { contentType?: unknown };
          if (typeof meta.contentType === "string") contentType = meta.contentType;
        } catch {
          // No sidecar, or one that doesn't parse: served without a type.
        }
        // The stream owns the handle from here and closes it at the end.
        const body = Readable.toWeb(handle.createReadStream()) as unknown as ReadableStream;
        return { body, size: info.size, ...(contentType ? { httpMetadata: { contentType } } : {}) };
      } catch (e) {
        await handle.close().catch(() => {});
        throw e;
      }
    },

    async put(key, value, options) {
      const { folder, id } = parseKey(key);
      const path = pathOf(folder, id);
      await ensureDir(dirname(path));
      const contentType = options?.httpMetadata?.contentType;
      // Sidecar first: a put that fails between the two leaves an orphan
      // sidecar, never a file served under another put's type.
      if (contentType) await writeAtomic(`${path}.json`, JSON.stringify({ contentType }));
      else await removeFile(`${path}.json`);
      await writeAtomic(path, value instanceof Uint8Array ? value : new Uint8Array(value));
    },

    async delete(keys) {
      // Every key is checked before any file goes.
      const parsed = (Array.isArray(keys) ? keys : [keys]).map(parseKey);
      for (const { folder, id } of parsed) {
        const path = pathOf(folder, id);
        await removeFile(path);
        await removeFile(`${path}.json`);
      }
    },

    async list({ prefix, cursor, limit }) {
      if (!PREFIX.test(prefix)) throw new Error("invalid blob prefix");
      const folder = prefix.slice(0, -1);
      let names: string[];
      try {
        names = await readdir(join(dir, folder));
      } catch (e) {
        if (isMissing(e)) return { objects: [], truncated: false };
        throw e;
      }
      // Sidecars and in-flight temporary files don't match an id.
      const ids = names.filter((n) => ID.test(n)).sort();
      const after = cursor === undefined ? ids : ids.filter((n) => n > cursor);
      const size = limit && limit > 0 ? Math.min(limit, DEFAULT_LIMIT) : DEFAULT_LIMIT;
      const page = after.slice(0, size);
      const objects: { key: string; uploaded: Date }[] = [];
      for (const id of page) {
        // Gone since the readdir (a concurrent delete): not listed.
        const info = await stat(pathOf(folder, id)).catch((e: unknown) => {
          if (isMissing(e)) return null;
          throw e;
        });
        if (info?.isFile()) objects.push({ key: `${prefix}${id}`, uploaded: info.mtime });
      }
      const truncated = after.length > page.length;
      return { objects, truncated, ...(truncated ? { cursor: page[page.length - 1] } : {}) };
    },
  };
}
