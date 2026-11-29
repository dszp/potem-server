// What the app needs from the platform it runs on. The web host
// (web-host.ts) answers it with the BFF, cookies and the page's own APIs; a
// desktop host would answer it another way. Nothing in this file names a BFF
// path or a platform API.

import type { SocketLike } from "../sync/push.ts";
import type { SyncStorage } from "../sync/storage.ts";
import type { UploadRequest } from "./uploads.ts";

/** The session ended; the signed-out flow has already run. */
export class SignedOutError extends Error {
  constructor() {
    super("signed out");
    this.name = "SignedOutError";
  }
}

/** A sync API request. `path` is the path after /api/v1/, with its query. A POST body is JSON. */
export type ApiFetch = (
  path: string,
  init?: { signal?: AbortSignal; method?: "POST"; body?: string },
) => Promise<Response>;

export interface Transport {
  api: ApiFetch;
  /** POST attachments (SYNC-API 5.6); resolves with the server's answer unchanged. */
  uploadAttachment(req: UploadRequest): Promise<Response>;
  /** The URL an <a> or <img> uses for an attachment. */
  attachmentUrl(id: string): string;
  /** Saves the attachment as `name`; does nothing once signed out. */
  saveAttachment(id: string, name: string): Promise<void>;
  /** A URL an <img> can load now, or null once signed out. */
  previewAttachment(id: string): Promise<string | null>;
  /** The URL an <img> or CSS background uses for a theme image (SYNC-API 4.9). */
  themeImageUrl(id: string): string;
}

export interface Session {
  readonly signedOut: boolean;
  onSignedOut(cb: () => void): () => void;
  /** true when requests can go out, refreshing first if due; false after the signed-out flow ran. Throws when unreachable. */
  ensureFresh(): Promise<boolean>;
  /** Runs while the app is ready (the web's idle sign-out); returns a stop function. */
  watch(): () => void;
  /** Starts sign-in, returning to `returnTo` (a path and query) afterwards. */
  signIn(returnTo: string): void;
  /** Ends the session; throws, still signed in, when the server refuses. */
  signOut(): Promise<void>;
}

/** Small per-install settings (theme, client_id). Not secrets. */
export interface Prefs {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface Host {
  transport: Transport;
  session: Session;
  /** A new push socket (SYNC-API 7). */
  openSocket(): SocketLike;
  /** A hidden page closes its socket after this long; null keeps it open. */
  hiddenSocketCloseMs: number | null;
  /** null when the platform has none. */
  prefs: Prefs | null;
  storage: SyncStorage;
}
