// Export All Tasks: the store's views (pending edits applied) as one
// potem-tasks file (sync/archive.ts), with each theme image's bytes read
// through the sync API. It works from saved rows offline: a picture that
// can't be read then goes without its bytes, and the file is still saved.

import { buildArchive, type ArchiveContent } from "../sync/archive.ts";
import { type ApiFetch, type Host, SignedOutError } from "./host.ts";
import { localDay } from "./note-text.ts";

/** The `app` the file names. The web build carries no version of its own. */
const APP = "Potem Web";

export interface ExportDeps {
  store: ArchiveContent;
  api: ApiFetch;
  saveFile: Host["saveFile"];
  now?: () => Date;
}

/**
 * Builds the file and hands it to `saveFile` as "Potem Tasks YYYY-MM-DD.json"
 * (the browser's local date, as the Apple apps use the device's). Rejects with
 * SignedOutError, saving nothing, when the session ended meanwhile: the
 * signed-out flow has cleared the store by then.
 */
export async function exportAllTasks(deps: ExportDeps): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const ids = deps.store.themeImages().map((p) => p.id);
  const jpegs = new Map<string, string | null>();
  // One at a time: a few pictures at most, and an offline fetch fails at once.
  for (const id of ids) jpegs.set(id, await readPicture(deps.api, id));
  const at = now();
  const archive = buildArchive(deps.store, {
    now: at,
    app: APP,
    // The page can't know the sync server's origin: only the BFF holds it
    // (SERVER_ORIGIN), and neither /sync/info nor GET /bff/session carries it.
    source: { kind: "server" },
    jpeg: (id) => jpegs.get(id) ?? null,
  });
  deps.saveFile(`Potem Tasks ${localDay(at)}.json`, JSON.stringify(archive, null, 2), "application/json");
}

/** The picture's bytes as base64; null when they can't be read. */
async function readPicture(api: ApiFetch, id: string): Promise<string | null> {
  try {
    const res = await api(`theme-images/${encodeURIComponent(id)}`);
    if (!res.ok) {
      console.warn(`theme image ${id} answered ${res.status}; exported without its bytes`);
      return null;
    }
    return base64(new Uint8Array(await res.arrayBuffer()));
  } catch (e) {
    if (e instanceof SignedOutError) throw e;
    console.warn(`theme image ${id} couldn't be read; exported without its bytes`, e);
    return null;
  }
}

function base64(bytes: Uint8Array): string {
  // String.fromCharCode takes its bytes as arguments, so a large picture goes in chunks.
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
