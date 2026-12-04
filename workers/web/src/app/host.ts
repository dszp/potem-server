// What the app needs from the platform it runs on. The web host
// (web-host.ts) answers it with the BFF, cookies and the page's own APIs; a
// desktop host would answer it another way. Nothing in this file names a BFF
// path or a platform API.

import type { SealedSecret } from "@potem/adapters/seal";
import type { SocketLike } from "../sync/push.ts";
import type { StoredAccount, SyncStorage } from "../sync/storage.ts";
import type { UploadRequest } from "./uploads.ts";

/**
 * Why the session ended. "signed_out" is the person's own sign-out (this tab's
 * button or another tab's): unsent edits are discarded and storage is erased.
 * "expired" is every other end (the BFF's answer, the page's idle or absolute
 * deadline): unsent edits stay in storage for the next sign-in.
 */
export type SignOutReason = "signed_out" | "expired";

/** The session ended; the signed-out flow has already run. */
export class SignedOutError extends Error {
  constructor() {
    super("signed out");
    this.name = "SignedOutError";
  }
}

/**
 * A request got no answer: the fetch rejected (offline, refused, timed out) or
 * the body never arrived. The one tag that says "network", as opposed to a
 * server that answered badly (a status, a body that doesn't parse or fit).
 */
export class NetworkError extends Error {
  constructor(readonly reason: unknown) {
    super(`no answer: ${reason instanceof Error ? reason.message : String(reason)}`);
    this.name = "NetworkError";
  }
}

/** `e` as the error a failed fetch reports: SignedOutError and NetworkError stay as they are, anything else is a NetworkError. */
export function noAnswer(e: unknown): unknown {
  return e instanceof SignedOutError || e instanceof NetworkError ? e : new NetworkError(e);
}

/**
 * A sync API request. `path` is the path after /api/v1/, with its query. A POST body is JSON.
 *
 * Once the session has ended, it runs the signed-out flow (if it hasn't run)
 * and throws SignedOutError. It never resolves with a response after sign-out,
 * including one that arrives after another request signed out, and never
 * returns a 401 for an ended session. A request that gets no answer rejects
 * with NetworkError. The outbox (isSignedOut), the loader and
 * remote.ts rely on this to stop instead of retrying.
 */
export type ApiFetch = (
  path: string,
  init?: { signal?: AbortSignal; method?: "POST" | "PUT"; body?: string },
) => Promise<Response>;

export interface Transport {
  api: ApiFetch;
  /**
   * POST attachments (SYNC-API 5.6); resolves with the server's answer unchanged.
   * Signs out as `api` does: after sign-out it throws SignedOutError, never a
   * response. editing.ts drops the uploads at sign-out, so the throw isn't retried.
   */
  uploadAttachment(req: UploadRequest): Promise<Response>;
  /** The URL an <a> or <img> uses for an attachment. */
  attachmentUrl(id: string): string;
  /** Saves the attachment as `name`; does nothing once signed out. */
  saveAttachment(id: string, name: string): Promise<void>;
  /** A URL an <img> can load now, or null once signed out. */
  previewAttachment(id: string): Promise<string | null>;
  /** The URL an <img> or CSS background uses for a theme image (SYNC-API 4.9). */
  themeImageUrl(id: string): string;
  /**
   * GET theme-images/{id}: the picture's bytes, under a time limit long enough
   * for a 15 MiB file (api's 30 s isn't). Signs out as `api` does.
   */
  readThemeImage(id: string): Promise<Response>;
}

/**
 * Signed out is final for this page, whatever the reason. `signedOut` never
 * goes back to false, the MirrorStore stays sealed, the outbox stays stopped
 * and, after a "signed_out" end, storage.erase() can't be undone, so signIn()
 * must end in a fresh page load (on a desktop, a fresh app state with new
 * instances of all of these).
 */
export interface Session {
  readonly signedOut: boolean;
  /** null while signed in; the reason the session ended, fixed once set (the first one wins). */
  readonly signOutReason: SignOutReason | null;
  /**
   * Runs `cb` with the reason once the session ends. Before any listener runs, the host has
   * cleared and sealed the MirrorStore (store.clear(), then store.seal()), so a
   * page still in flight can't repopulate it; editing's sign-out handling
   * relies on that. The store is the host's to seal: the web host does it in
   * session.ts endSession.
   */
  onSignedOut(cb: (reason: SignOutReason) => void): () => void;
  /** true when requests can go out, refreshing first if due; false after the signed-out flow ran. Throws when unreachable. */
  ensureFresh(): Promise<boolean>;
  /** Runs while the app is ready (the web's idle sign-out); returns a stop function. */
  watch(): () => void;
  /**
   * Ends the session as "expired" without the network (a saved deadline passed
   * before the page could ask): the same flow as the BFF answering signed out.
   */
  expire(): void;
  /** Starts sign-in, returning to `returnTo` (a path and query) afterwards. */
  signIn(returnTo: string): void;
  /**
   * Ends the session with reason "signed_out" and deletes what this device
   * saved. With no answer from the server it still does both, and the
   * sign-out stays pending (signOutPending) until the server hears it; it
   * throws, still signed in, only when the server answers with a refusal.
   */
  signOut(): Promise<void>;
  /**
   * After the session expired: deletes what this device saved for it, the
   * unsent edits included, and asks the server to end it. No answer still
   * deletes, and leaves the sign-out pending. Rejects while signed in.
   */
  discardSaved(): Promise<void>;
  /**
   * A sign-out the server hasn't heard yet: this device holds no data, but the
   * session could still sign the browser back in. Kept across page loads; a
   * page that finds it set calls finishSignOut() before anything else.
   */
  readonly signOutPending: boolean;
  /** Calls `cb` when signOutPending may have changed. Returns an unsubscribe. */
  onSignOutPending(cb: () => void): () => void;
  /**
   * Sends the pending sign-out to the server. true once nothing is pending
   * (the server confirmed the session ended, or nothing was pending); false
   * otherwise, the sign-out still pending. Never rejects. The host also sends
   * it when the network returns.
   */
  finishSignOut(): Promise<boolean>;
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
  /** Saves `parts`, joined, as a file named `name`, of media type `type`, where the person chooses or the platform's downloads go. */
  saveFile(name: string, parts: BlobPart[], type: string): void;
  /**
   * Seals `plaintext` to an adapter's public key (base64url, uncompressed P-256)
   * for one field at one settings rev, so the server can carry it without
   * reading it. Rejects with an Error whose message is `sealed_secret_bad_public_key`,
   * `sealed_secret_label_invalid` or `sealed_secret_failed`.
   */
  sealSecret(publicKey: string, adapterId: string, fieldId: string, rev: number, plaintext: string): Promise<SealedSecret>;
  /**
   * Opens this account's storage; call it once per page, before anything
   * writes. Rejects when there is nothing to open (no stored key and no
   * network, signed out, or an invalid server id); the app then runs on
   * memory storage and shows its sign-in or load-failure screen.
   */
  openStorage(): Promise<OpenedStorage>;
}

export interface OpenedStorage {
  storage: SyncStorage;
  /** What was saved: rows to hydrate, the cursor, unsent and applied mutations. Empty for a new database. */
  saved: StoredAccount;
  /** true when this start has no network answer yet (opened from a stored key). */
  offline: boolean;
  /**
   * The check of the stored key and server against the network. Settled at
   * once after an online open; after an offline open it settles at the first
   * network answer, and stays pending while there is none. `saved` was read
   * before it: after "rekeyed" or "wrong_server" its rows are no longer on
   * disk, so re-read storage before trusting them.
   */
  keyCheck: Promise<KeyCheck>;
  /**
   * Runs the check again (the session, then the server's id) and returns its
   * result; once keyCheck has settled it returns that. An offline start's first
   * check gets no answer, so the page must call this when the network comes
   * back, and never await keyCheck without such a trigger. "unchecked" means
   * still no answer.
   */
  recheck(): Promise<KeyCheck>;
  /**
   * After a "wrong_server" check that switched, ends the refusal of writes.
   * Call it once the page has dropped everything it showed or queued from the
   * old server; a write issued before the call never lands. Does nothing otherwise.
   */
  acknowledgeWrongServer(): void;
  /**
   * Hands the database to another tab: closes it after every call already
   * made, keeping what is stored (the unsent edits included) for that tab to
   * open. Every later call rejects, and no later key check or sign-out touches
   * the database. A sign-out already in flight finishes first, and when it
   * signs out it deletes the database instead.
   */
  close(): Promise<void>;
}

/** What the network said about the stored key and server. */
export type KeyCheck =
  /**
   * No answer: the stored key stays (recheck and verifyKey return it; keyCheck waits for an answer).
   * `cause`: "network" when nothing answered, "server" when something did and it wasn't usable.
   */
  | { status: "unchecked"; cause?: "network" | "server" }
  /** The stored key is the session's (or was set from it at an online open). */
  | { status: "same" }
  /** A new sign-in to the same server: the outbox moved to the new key, the rows were dropped. */
  | { status: "rekeyed" }
  /**
   * The database belonged to server `from`, the session to `to`. It was never
   * re-keyed: it was destroyed with its `unsent` edits (null when they
   * couldn't be counted) and, when `switched`, potem-<to> opened in its place. Writes are refused until
   * acknowledgeWrongServer(). `switched: false` means no database could be
   * opened, the person signed out meanwhile, or potem-<from> could be neither
   * erased nor deleted (it is kept, with its remembered id, for a sign-out or
   * the next start to remove): storage is unusable, and the page should show
   * its load-failure screen or reload.
   */
  | { status: "wrong_server"; from: string; to: string; unsent: number | null; switched: boolean }
  /**
   * The check failed (a data_key that won't import, a rekey that failed). The
   * old key and ciphertexts are kept for the next start to try again; this
   * page should show its load-failure screen or reload.
   */
  | { status: "failed" };
