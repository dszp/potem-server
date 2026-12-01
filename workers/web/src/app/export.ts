// Export All Tasks: every task the account holds, as one potem-tasks file
// (sync/archive.ts). The page's own mirror holds only the active scope (open
// tasks and the last 30 days' completions, SYNC-API 4.5), and a file used with
// the Apple app's Replace Everything must not lose the older completions, so
// the export pulls the feed again under scope=all into a throwaway store:
// nothing is written to storage, and the live store and its cursor are left
// alone. The outbox's pending edits are laid over it as the live store lays
// them, so the file shows unsent edits too. That pull needs the network: an
// offline export is refused rather than saving the active scope alone.

import { archiveParts, buildArchive } from "../sync/archive.ts";
import type { Mutation } from "../sync/mutation.ts";
import type { PendingContext } from "../sync/overlay.ts";
import { pullAll } from "../sync/pull.ts";
import type { SyncStorage } from "../sync/storage.ts";
import { MirrorStore } from "../sync/store.ts";
import { type ApiFetch, type Host, type Session, SignedOutError, type Transport } from "./host.ts";
import { changesFetchPage } from "./loader.ts";
import { localDay } from "./note-text.ts";

/** The `app` the file names. The web build carries no version of its own. */
const APP = "Potem Web";

export interface ExportDeps {
  api: ApiFetch;
  readThemeImage: Transport["readThemeImage"];
  saveFile: Host["saveFile"];
  session: Pick<Session, "signedOut">;
  /** Whether the network is up (connectivity); false refuses at once. */
  online: boolean;
  /** The outbox's pending edits and the store's context, read when the export began. */
  pending: readonly Mutation[];
  context: PendingContext;
  /** false once the session has ended or this tab has handed its data to another: nothing is saved then. */
  stillCurrent: () => boolean;
  now?: () => Date;
}

export type ExportResult =
  | { status: "offline" }
  /** Saved. unreadPictures went without their bytes; tasksLeftOut had no list and no default list to go to. */
  | { status: "saved"; unreadPictures: number; tasksLeftOut: number };

/**
 * Builds the file and hands it to `saveFile` as "Potem Tasks YYYY-MM-DD.json"
 * (the browser's local date, as the Apple apps use the device's). Rejects,
 * saving nothing, when the session ends (SignedOutError) or the tab stops
 * being current before the file is saved, and on any other failure.
 */
export async function exportAllTasks(deps: ExportDeps): Promise<ExportResult> {
  // Everything from the page is read now, before the first await: a resync,
  // a sign-out or another tab's Use here can change it while the pull runs.
  const pending = [...deps.pending];
  const context = { ...deps.context };
  if (!deps.online) return { status: "offline" };

  const store = new MirrorStore();
  store.setPending(pending, context);
  // Online at the start: a pull with no answer from here on (a dropped
  // connection, the 30 s timeout) is a failure to try again, not "offline".
  await pullAll(changesFetchPage(deps.api, deps.session, "all"), store, DISCARD, null);

  const jpegs = new Map<string, string>();
  let unreadPictures = 0;
  // One at a time: a few pictures at most, each up to 15 MiB.
  for (const { id } of store.themeImages()) {
    // Each read can take minutes; stop once the file can't be saved anyway.
    if (!deps.stillCurrent()) throw new Error("export: this tab is no longer the active one");
    const b64 = await readPicture(deps.readThemeImage, id);
    if (b64 === null) unreadPictures += 1;
    else jpegs.set(id, b64);
  }

  const at = (deps.now ?? (() => new Date()))();
  const { archive, tasksLeftOut } = buildArchive(store, {
    now: at,
    app: APP,
    // The page can't know the sync server's origin: only the BFF holds it
    // (SERVER_ORIGIN), and neither /sync/info nor GET /bff/session carries it.
    source: { kind: "server" },
  });
  const parts = archiveParts(archive, (id) => jpegs.get(id) ?? null);
  if (deps.session.signedOut) throw new SignedOutError();
  if (!deps.stillCurrent()) throw new Error("export: this tab is no longer the active one");
  deps.saveFile(`Potem Tasks ${localDay(at)}.json`, parts, "application/json");
  return { status: "saved", unreadPictures, tasksLeftOut };
}

/** pullAll commits each page to storage; the export's pull keeps nothing. */
const DISCARD: SyncStorage = {
  load: async () => ({ rows: [], cursor: null, complete: false, outbox: [] }),
  commit: async () => {},
  erase: async () => {},
  meta: async () => null,
  setMeta: async () => {},
};

/** The picture's bytes as base64; null when they can't be read. */
async function readPicture(read: Transport["readThemeImage"], id: string): Promise<string | null> {
  try {
    const res = await read(id);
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

/** The line shown under Export All Tasks after a run: its result, or "failed". */
export function exportNotice(r: ExportResult | "failed"): string {
  if (r === "failed") return "Export didn't finish. Try again.";
  if (r.status === "offline") return "Connect to export all tasks.";
  const out = ["Exported."];
  if (r.unreadPictures > 0) out.push(r.unreadPictures === 1 ? "1 picture couldn't be read." : `${r.unreadPictures} pictures couldn't be read.`);
  if (r.tasksLeftOut > 0) out.push(r.tasksLeftOut === 1 ? "1 task with no list was left out." : `${r.tasksLeftOut} tasks with no list were left out.`);
  return out.join(" ");
}
