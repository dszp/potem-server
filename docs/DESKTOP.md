# Potem for Windows, then Android: design

Status: design approved by David on 2026-11-29; phase 0 (the seams in `workers/web`) is built, nothing else is. Written 2026-11-28.

Potem for Windows is a Tauri 2 app: a Rust shell around the system WebView2, running the
web client's React app (`workers/web/src/app`) and its TypeScript sync engine
(`workers/web/src/sync`). It looks like Potem, as the Mac app and the web client do, and
behaves like a Windows app. It works offline and syncs with a Potem server, and it also
offers a local-only account that needs no server (phase 4).

Android comes later, as a phase of the same design rather than a separate project: Tauri
2's Android target runs the same web client and the same Rust shell. Windows is built
first. Where a part of the design differs on Android, the difference is stated in the
section that owns that part, and "Android later" collects what is specific to Android.

This document is for the developer who builds it. It covers where the code lives, the
seams the web client needs, how the Rust shell takes the place of the web client's
backend-for-frontend (BFF), the platform boundaries in that shell, sign-in, storage,
background behaviour, Windows behaviour, and the build phases.
The server contract is `docs/SYNC-API.md`; the web client's current architecture is the
"Web client" section of `CLAUDE.md`.

## Why Tauri

The other options were rejected before this design:

- A native WinUI or C# app would be a third sync engine, and it would have the Fluent
  look the owner doesn't want.
- Electron is the same idea at about 150 MB per install.
- Swift on Windows has no SwiftUI, and SyncKit's Keychain, socket and GRDB code is
  unproven there.
- A PWA alone has no durable offline database, can't show reminders while closed, and
  needs the web Worker deployed.

That leaves two sync engines in all: Swift (SyncKit, for the Apple apps) and TypeScript
(web, Windows and Android). Anything Windows or Android needs from the engine goes into `src/sync`, so the
web client gets it too.

## Where the code lives

| Path | What it holds |
| --- | --- |
| `workers/web/src/sync/` | The engine, unchanged in kind: host-free, plus the storage interface (below). |
| `workers/web/src/app/` | The React app, plus the host interfaces (`host.ts`) it is given at start. |
| `workers/web/src/hosts/tauri/` | The Tauri host's page side, for Windows and Android alike: the Transport, Session, socket and storage implementations over Tauri commands, and the entry (`index.html`, `main.tsx`). |
| `apps/tauri/` | The Rust shell: `Cargo.toml`, `src/` (with `src/platform/windows.rs` and `src/platform/android.rs`), `tauri.conf.json`, `capabilities/`, icons; later `gen/android/` (the Android project Tauri generates) and `plugins/` (the small Kotlin plugins Android needs). |

The page-side code goes under `workers/web/src/hosts/`, next to `hosts/cloudflare`,
because that folder already means "the code that knows one runtime". The Rust crate does
not go under `workers/`: ROADMAP section 12 keeps one folder there per Worker, and the
crate is not a Worker. It has its own toolchain (Cargo, a Windows build machine, later
the Android SDK), its own
version and its own release cycle. It stays in this repository for the reason section 12
gives for the web client: it uses `src/app` and `src/sync` as source, so a contract
change and every consumer land in one commit.

`hosts/tauri` is page code, so it compiles under `workers/web/tsconfig.json` (DOM, JSX),
not `tsconfig.worker.json`. A boundary test, like the existing ones, holds these rules:

- `src/app` and `src/sync` import nothing from `src/hosts/tauri`.
- `src/hosts/tauri` imports nothing from `src/bff` or `src/hosts/cloudflare`.
- Only `src/hosts/tauri` imports `@tauri-apps/*`.

Tauri's `build.frontendDist` points at `workers/web/dist-desktop`, built by a second Vite
entry (`src/hosts/tauri/index.html`). The web build and its wrangler deploy don't change.
`@tauri-apps/cli` and `@tauri-apps/api` join the root `package.json` as development and
runtime dependencies. The Tauri app gets its own version and CHANGELOG, tagged
`app-vX.Y.Z` for Windows and Android together, as section 12's versioning rule asks for
each deployable.

## The Rust shell plays the BFF's role

On the web, the BFF holds the tokens in a sealed cookie, so page JavaScript never sees
them and an injected script can't steal them. The desktop app keeps that property by
moving the same job into Rust:

- Rust holds the access token, the refresh token and, on servers behind Cloudflare
  Access, the Access token. They live in the platform's secret store (see "Platform
  boundaries") and in Rust memory, never in plain files, logs, webview storage or an IPC
  message to the page.
- Rust attaches `Authorization: Bearer` (and `cf-access-token` when there is one) to
  each request, and only to the account's own origin. This is the host pin the server's
  Graph clients use (`assertGraphUrl`), applied to the server.
- Rust refreshes the access token, with the same `resource`, before it expires and once
  after a 401. Refreshes are single-flight: one refresh runs at a time, and requests
  waiting on it reuse its result. Refresh tokens rotate, so Rust writes the new refresh
  token to the secret store **before** it uses the new access token. If that write
  fails, Rust keeps the new token in memory, retries the write, and never falls back to
  the old one.
- Rust exposes Tauri commands with the same shape the app's BFF transport has: a fetch
  for allowlisted sync API paths, a session read and refresh, and sign-out (see "The
  seams").
- Rust opens the push socket straight to the server's `GET /api/v1/sync/socket`
  (SYNC-API section 7) with the bearer header, and relays its messages to the page over
  a Tauri channel.

Rust enforces the same path allowlist and body limits as the BFF (`src/bff/api.ts`): the
`GET` paths, `POST sync/mutations` with a JSON body of at most 256 KiB, and the upload
route once it exists. Keep the list in one file both read, or test that the two lists
match, so they can't drift.

What this protects, stated plainly: a script injected into the webview can't read or
send away a token. It can still call the commands while the app runs, and so act as the
owner through the allowlist, exactly as it could call `/bff/api/*` on the web.

### Platform boundaries

The Rust shell's core (transport, refresh, socket relay, storage commands, the
allowlist) is the same on every platform. What differs sits behind five Rust traits,
each with a Windows and an Android implementation in `src/platform/`:

| Trait | Windows | Android |
| --- | --- | --- |
| `SecretStore`: put, get and delete a secret by name | Credential Manager | A key in the Android Keystore that never leaves it, wrapping secrets kept as ciphertext in app-private storage |
| `DataDir`: where accounts and databases live | The per-user local data folder (under `%LOCALAPPDATA%`), readable only by that Windows user | The app's private internal storage, readable only by the app |
| `RedirectReceiver`: receives the OAuth redirect | A listener on `http://127.0.0.1:<port>/cb` | An https App Link, or a custom scheme, through an Auth Tab (see "Sign-in") |
| `ReminderScheduler`: shows reminders at their times | Windows scheduled toasts, which need the package identity MSIX gives (phase 3), plus in-process timers as a backstop | Exact alarms (`AlarmManager`), rescheduled after a reboot |
| `BackgroundSync`: pulls while the app isn't in front | Nothing extra: the process keeps running in the tray | Periodic WorkManager work |

**Secret store layout.** One secret per entry, keyed by account:
`potem/<server_id>/refresh`, `potem/<server_id>/access-cf`. On Windows, Microsoft limits
a credential's secret to 2,560 bytes (`CRED_MAX_CREDENTIAL_BLOB_SIZE`,
[CREDENTIAL structure](https://learn.microsoft.com/windows/win32/api/wincred/ns-wincred-credentialw)),
so each token gets its own entry rather than one JSON blob; an Access JWT alone can be
over a kilobyte. The `keyring` crate is at 4.x and now sits on `keyring-core` with
per-platform store crates (`windows-native-keyring-store` for Credential Manager;
[keyring on docs.rs](https://docs.rs/keyring/latest/keyring/)); the Windows
implementation can use `keyring-core` with that store directly. On Android, don't use
Jetpack's `EncryptedSharedPreferences`: the whole `security-crypto` library is deprecated
as of 1.1.0, and its reference points to the Keystore with `javax.crypto` instead
([security-crypto reference](https://developer.android.com/reference/androidx/security/crypto/package-summary)).
The Android implementation is a small Kotlin plugin that keeps an AES-GCM key in the
Keystore and stores each secret's ciphertext in a private file. The non-secret account
record (origin, `server_id`, `client_id`, display email) goes in an accounts file under
`DataDir`.

The secret stores protect the tokens from other users and from a copied disk. On
Windows they don't protect against malware running as the same user, which can read any
generic credential that user owns. On Android the app sandbox gives other apps no access
to the app's files or Keystore key.

`ReminderScheduler` and `BackgroundSync` read from the account database directly
("Storage" says what it holds for them), so they work while no page is loaded. The
reminders and the background sections say how each platform uses them.

### The rejected alternative: fetch from the webview

The page could call the server itself, with the token in JavaScript and `Authorization`
set by `fetch`. That is rejected for three reasons:

1. The tokens would be in page JavaScript. One injected script, through a dependency or
   a rendering bug, could send the refresh token anywhere, and a refresh token is good
   for 14 days.
2. The browser `WebSocket` API can't set an `Authorization` header, and SYNC-API section
   7.1 requires it on the socket upgrade. The token would have to go in the URL, which
   puts it in logs.
3. It makes the server's CORS behaviour part of the contract. Today the OAuth library
   (`@cloudflare/workers-oauth-provider` 1.2.3, `withCorsHeaders`) already reflects any
   `Origin` on token-bearing `/api/v1` responses and answers preflights, but the
   anonymous `GET /api/v1/sync/info` probe (`handlePublicApiRequest`) sends no CORS
   headers, and Cloudflare Access at the edge answers a preflight with its login
   redirect. Relying on that would mean testing and documenting CORS on `/api/v1` for
   one client.

Because every request leaves from Rust, the webview's origin (`http://tauri.localhost`
on Windows) never reaches the server, and the server needs no CORS or `Origin` change.

The Tauri HTTP and WebSocket plugins don't change this. `tauri-plugin-http` runs the
request in Rust, but the page supplies the URL and headers, so the token would still be
in JavaScript; its scope allowlist limits origins, not who holds the token
([HTTP client plugin](https://v2.tauri.app/plugin/http-client/)).
`tauri-plugin-websocket` also connects from Rust
([WebSocket plugin](https://v2.tauri.app/plugin/websocket/)), but its documentation
shows no way to set request headers, and the page would again supply them. The shell
uses its own commands: `reqwest` for HTTP and `tokio-tungstenite` for the socket.

## The seams

Today `src/app` assumes the BFF in four places: `api.ts` (`BffFetch`, paths under
`/bff/api/`), `session.ts` (`/bff/session`, refresh, idle timer, cross-tab lock),
`App.tsx` (`new WebSocket("/bff/socket")` and the `/auth/login` link), and `model.ts`
(`attachmentHref`, a navigation to `/bff/api/attachments/<id>`). Phase 0 puts these
behind interfaces that both hosts implement. The web host implements them with the BFF,
as it does now; the desktop host implements them with Tauri commands. The engine
already takes its I/O injected (`pull.ts` takes `FetchPage`, `outbox.ts` takes `send`,
`push.ts` takes `open`) and stays host-free.

```ts
// workers/web/src/app/host.ts (as shipped; comments shortened)

class SignedOutError extends Error {}   // the session ended; the signed-out flow has already run

/** `path` is the path after /api/v1/, with its query. A POST body is JSON. */
type ApiFetch = (
  path: string,
  init?: { signal?: AbortSignal; method?: "POST"; body?: string },
) => Promise<Response>;

interface Transport {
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

type SignOutReason = "signed_out" | "expired";

interface Session {
  readonly signedOut: boolean;
  /** null while signed in; the reason the session ended, fixed once set. */
  readonly signOutReason: SignOutReason | null;
  onSignedOut(cb: (reason: SignOutReason) => void): () => void;
  /** true when requests can go out, refreshing first if due; false after the signed-out flow ran. Throws when unreachable. */
  ensureFresh(): Promise<boolean>;
  /** Runs while the app is ready (the web's idle sign-out); returns a stop function. */
  watch(): () => void;
  /** Ends the session as "expired" without the network (a saved deadline passed). */
  expire(): void;
  /** Starts sign-in, returning to `returnTo` (a path and query) afterwards. */
  signIn(returnTo: string): void;
  /**
   * Ends the session with reason "signed_out" and deletes local data. With no answer from
   * the server it still does both and leaves the sign-out pending; throws, still signed in,
   * only when the server answers with a refusal.
   */
  signOut(): Promise<void>;
  /** After an expiry: deletes local data, kept edits included, and asks the server to end the session. */
  discardSaved(): Promise<void>;
  /** A sign-out the server hasn't heard: the next start sends it before anything else. */
  readonly signOutPending: boolean;
  onSignOutPending(cb: () => void): () => void;
  /** Sends the pending sign-out; true once nothing is pending, false when it got no answer. */
  finishSignOut(): Promise<boolean>;
}

/** Small per-install settings (theme, client_id). Not secrets. Same method names as Storage. */
interface Prefs {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface Host {
  transport: Transport;
  session: Session;
  openSocket(): SocketLike;            // the engine's existing type
  hiddenSocketCloseMs: number | null;  // a hidden page closes its socket after this long; null keeps it open
  prefs: Prefs | null;                 // null when the platform has none
  /** Opens this account's storage once per page; rejects when there is nothing to open. See "Storage". */
  openStorage(): Promise<OpenedStorage>;
}

interface OpenedStorage {
  storage: SyncStorage;
  saved: StoredAccount;          // what was on disk when it opened; empty for a new database
  offline: boolean;              // opened from a stored key, with no network answer yet
  keyCheck: Promise<KeyCheck>;   // the stored key and server against the network; pending while offline
  recheck(): Promise<KeyCheck>;  // runs the check again (call it when the network returns)
  acknowledgeWrongServer(): void; // ends the write refusal after a wrong_server switch
  close(): Promise<void>;        // hands the database to another tab, keeping what is stored
}

type KeyCheck =
  | { status: "unchecked"; cause?: "network" | "server" }
  | { status: "same" }
  | { status: "rekeyed" }     // new sign-in to the same server: outbox re-keyed, rows dropped
  | { status: "wrong_server"; from: string; to: string; unsent: number | null; switched: boolean }
  | { status: "failed" };
```

**These interfaces must not depend on the shell.** They name what the page needs, not
how Tauri provides it: no Tauri types, no command names, no event names cross them, and
only `src/hosts/tauri` knows that Tauri exists. The reason is the Android fallback. If
Tauri on Android proves too rough, the plan is Capacitor around the same web UI, which
means a new native layer (Kotlin in place of the Rust shell) but the same page. That is
only cheap if `src/app` and `src/sync` reach the shell solely through `Transport`,
`Session`, `openSocket` and `SyncStorage` (opened through `Host.openStorage`), so that a `src/hosts/capacitor` could
implement them without a change above it.

`api` keeps returning a `Response`, so the call sites in `loader.ts`, `editing.ts` and
`remote.ts` don't change. The desktop implementation builds a `Response` from the
command's status, headers and body.

Three rules about sign-out hold for every host. `host.ts` states them too. The session's
end also carries a reason: `"signed_out"` is the person's own sign-out (the button, or
another window's), which discards unsent edits and erases the storage, and `"expired"` is
every other end (the server's answer, a passed deadline), which keeps the stored outbox
for the next sign-in to the same server.

1. **The host clears and seals the mirror first.** Before any `onSignedOut` listener
   runs, the host has called `store.clear()` and then `store.seal()` on the
   `MirrorStore`, so a feed page still in flight can't repopulate it. The web host does
   this in `session.ts` (`endSession`), and `editing.ts`'s sign-out listener relies on
   it.
2. **No response after sign-out.** Once the session has ended, `api` and
   `uploadAttachment` run the signed-out flow if it hasn't run and throw
   `SignedOutError`. They never resolve with a response after sign-out, including one
   that arrives after another request signed out, and never return a 401 for an ended
   session. The outbox (`isSignedOut`), the loader and `remote.ts` stop on that error
   instead of retrying.
3. **Signed out is final for the page.** `signedOut` never goes back to false, the
   store can't be unsealed, the outbox stays stopped and, after `"signed_out"`,
   `storage.erase()` can't be undone. `signIn()` must therefore end in a fresh page load; on the desktop, a fresh
   app state with new instances of all of these.

The two hosts differ behind the interfaces in these ways:

- **Refresh.** The web transport retries after `401 session_refresh_needed`, because
  the BFF never refreshes on its own. On the desktop, Rust refreshes itself, so the
  transport never sees `session_refresh_needed`. It sees `signed_out` only when the
  server refuses the refresh token (`invalid_grant`), or the Access session has ended.
- **Idle timeout and cross-tab state.** `watchSession`, the Web Lock and the
  `potem-session` BroadcastChannel stay in the web host, which runs the idle sign-out
  from `Session.watch()`. The desktop has one window, one session and no idle sign-out
  (see "Where the web app's behaviour differs"), so its `watch()` does nothing. It also
  sets `hiddenSocketCloseMs` to `null` to keep a hidden window's socket open.
- **Attachments.** The app names an attachment by id and asks the host: `attachmentUrl`
  for a link, `saveAttachment` to save, `previewAttachment` for an image the modal shows.
  On the web, `saveAttachment` checks the session and clicks an
  `<a download>`, as `download.ts` does. On the desktop, the command shows the
  Windows Save dialog and Rust streams the file to disk. "Open" saves to a temporary
  folder, marks the file as downloaded from the internet (the `Zone.Identifier`
  stream), and opens it with its default app, so SmartScreen and Office's Protected View
  still apply.
- **Theme images.** The web URL is `/bff/api/theme-images/<id>`. The desktop registers
  a custom URI scheme in Rust that fetches the image with the bearer token and serves it
  to the webview; the app's CSP lists that scheme under `img-src`.
- **Uploads.** Web milestone 3b (in progress on another branch) adds an attachment
  upload path; it goes in as `Transport.uploadAttachment`, not as a direct `fetch`.
  `UploadSource` is a `Blob` on the web. On the desktop it is either a file path (from
  the Open dialog or a Tauri drag-and-drop event), which Rust reads and streams, or
  bytes from a paste, sent as a raw IPC body.
- **Theme preference.** Milestone 3b also adds a theme boot script. The preference goes
  in `Prefs`: `localStorage` on the web, a settings file the Rust shell owns on the
  desktop. The desktop shell reads it before the window is shown, so the window opens
  in the right theme with no flash.
- **`client_id`.** `editing.ts` keeps the mutation `client_id` in `localStorage`
  (`potem.client_id`). It moves behind `Prefs` on the web, and into the account's
  database on the desktop, because it is per account (SYNC-API section 14.2).

## Sign-in

The app signs in as the Mac app does (potem-apple `docs/HANDOFF.md`, "Sign-in";
`SyncKit/Auth/LoopbackReceiver.swift`). All of it runs in Rust; only the redirect
receiver differs by platform (Windows here, Android under "The Android redirect").

1. The person types the server's URL. It is never built in. Rust accepts `https`
   origins only, plus `http` on a loopback host for development builds.
2. Rust calls `GET /api/v1/sync/info` without a token and reads `server_id`. A redirect
   to a `cloudflareaccess.com` login instead of JSON means Access is in front (SYNC-API
   section 8.1); Rust then uses the Access sign-in path in step 5.
3. The `RedirectReceiver` gets ready. On Windows, Rust starts a listener on `127.0.0.1`
   on a free port, serving one path, `/cb`.
4. If this server has no stored client, Rust registers one: `POST /register` with
   `token_endpoint_auth_method: "none"`, a fixed `client_name` (for example "Potem for
   Windows", so the consent page and the grant list show it the same way on every
   server), and `redirect_uris: ["http://127.0.0.1:<port>/cb"]`. It stores the returned
   `client_id` with the account. The OAuth library matches loopback redirect URIs
   without the port (RFC 8252 section 7.3; `isValidRedirectUri` in the library), so one
   registration keeps working when a later sign-in gets another port. This was
   confirmed against a test server. The host must be the literal `127.0.0.1`: a
   `http://localhost:<port>/cb` redirect is refused with 400 on any port, so the
   listener and the registered URI both use `127.0.0.1`. The Mac app now keeps one
   client per server across ports, too.
5. Rust opens the system browser at `/authorize` (or `/app/signin` when Access is in
   front) with `response_type=code`, `client_id`, `redirect_uri`, a random `state`,
   `code_challenge` with `code_challenge_method=S256`, and
   `resource=<origin>/api/v1`. The sign-in never happens in the webview: the person
   sees the real browser, with its address bar and password manager.
6. The browser goes through the consent page, the Microsoft sign-in and the
   `OWNER_EMAIL` gate, then arrives at `/cb`. Rust checks `state`, answers with a short
   page that says to return to the app, and stops listening.
7. Rust redeems the code at `/token` with the verifier, the same `redirect_uri` and
   `resource=<origin>/api/v1`. It stores the refresh token (and `cf_access_token` with
   `cf_access_expires_at` when present) in the secret store, keeps the access token in
   memory, and brings the window to the front.

Access tokens last one hour; refresh tokens slide to 14 days from last use. An app left
closed for more than 14 days signs in again; its local data stays. A refresh doesn't
return a new Access token, so when `cf_access_expires_at` passes or Access answers with
its login redirect, the app repeats sign-in, as section 8.1 step 5 says.

**Server change needed for Access only.** `/app/signin` checks `redirect_uri` against
`ACCESS_HANDOFF_REDIRECT_URIS` by exact string match (`handoffRedirectAllowed` in
`packages/core/auth/access.ts`). A loopback URI with a different port each time can't
match. Change `handoffRedirectAllowed` to compare a loopback entry as the library does:
same scheme, host, path and query, any port. The alternative, a fixed port for the
desktop app, fails whenever another program holds that port. Servers without Access need
no change. The Mac app's loopback redirect would meet the same check if it signed in
through `/app/signin`.

### The Android redirect

A `127.0.0.1` listener is a poor fit on Android: the app can be suspended while the
browser is in front, so the listener may not be running when the redirect arrives. The
Android `RedirectReceiver` opens the authorization URL in an Auth Tab, a Custom Tab made
for sign-in that hands the redirect back to the app. Auth Tab needs Chrome 137 or later
and falls back to a plain Custom Tab otherwise
([Auth Tab guide](https://developer.chrome.com/docs/android/custom-tabs/guide-auth-tab)).
It takes one of two redirect kinds; here is what each needs from the server, checked
against the OAuth library (`validateRedirectUri` in `oauth-provider.js`) and SYNC-API
section 8:

- **An https App Link (recommended).** The redirect is an https URL on a domain the
  app's publisher owns: `https://potemlist.com/oauth/callback`, on the owner's planned
  public website; Auth Tab
  verifies through Digital Asset Links that the domain and the app belong together. The
  library accepts any https redirect URI at `/register`, so the server needs no change.
  The domain serves `/.well-known/assetlinks.json` naming the app's package and signing
  certificate fingerprint ([Tauri deep linking](https://v2.tauri.app/plugin/deep-linking/)).
  This is the Android form of the plan section 8 already sets for iOS: one fixed
  callback domain the app owns, not one per server. A static file there is enough, and
  the same site can serve the Apple apps' `apple-app-site-association` file later. If
  that domain were a Potem server instead, the server would need a small change: serve
  `assetlinks.json` from configuration, as it serves `apple-app-site-association` from
  `APPLE_TEAM_ID` and `APPLE_BUNDLE_IDS`. With Access in front, list the exact URI in
  `ACCESS_HANDOFF_REDIRECT_URIS`; an https URI has no port problem.
- **A custom scheme** (for example `com.example.potem:/oauth/callback`). The library
  refuses private-use schemes unless the server sets `allowPrivateUseRedirectUris`, and
  section 8 keeps that off deliberately: any app can claim the same scheme and receive
  the code. PKCE stops that app redeeming the code, but the https link stops it receiving
  the code at all. Choosing this needs that server option turned on, and a revision of
  section 8.

The App Link has one open risk: whether a server-side 302 at the end of the sign-in
(consent page, then Microsoft, then the server's redirect to the callback) reliably
lands in the app. With Auth Tab the browser watches for the redirect host itself, so it
should; in the plain Custom Tab fallback, Android's handling of App Links after a chain
of redirects is the part I couldn't confirm. The first Android sign-in tests it. If it
fails, the callback page on the app's domain can show a button that opens the same App
Link, which counts as a user gesture.

### Sign-out

Sign-out revokes the refresh token at `/token` with `token_type_hint` (the web BFF's
`revoke` in `src/bff/auth.ts` does the same as a confidential client; the app sends its
public `client_id`), deletes the account's secrets, and deletes the account's
database (SYNC-API section 14.2: removing an account deletes its file). If edits are
unsent, it first says how many will be lost and gives the outbox up to 3 seconds to send
them, as the web client's Sign out button does.

## Storage

The offline requirement needs the mirror and the outbox on disk. The storage interface
lives in `src/sync` and uses host-free types only; the desktop implements it with SQLite
through Rust commands. The web has implemented it since milestone 5 as an encrypted
IndexedDB database (`src/app/idb-storage.ts`, `crypt.ts`, `open-storage.ts`): one
database per server, `potem-<server_id>`, with every value AES-GCM encrypted under a
non-extractable key made from the BFF's per-session `data_key`, and bound to its record
(`<store>:<key>` is the AES-GCM additional data). It runs the same
`describeStorageContract` suite as `memoryStorage()`. The sections below describe the
interface both implement; "Opening storage" describes the part that moved into the host.

```ts
// workers/web/src/sync/storage.ts (as shipped; comments shortened)

interface StoredMutation {
  mutation: Mutation;            // id and at as first enqueued
  state: "unsent" | "applied";   // applied: answered, waiting for a pull to land
}

interface StoredAccount {
  cursor: string | null;
  /** false while a full sync is still paging. */
  complete: boolean;
  rows: readonly FeedChange[];   // one current row per (kind, id), as the feed last sent it
  outbox: readonly StoredMutation[];   // in the order first put
}

/** One atomic write. */
interface Commit {
  reset?: true;                  // delete every row (not the mutations) before applying `rows`
  rows?: readonly FeedChange[];  // upserts and deletion records
  cursor?: string;
  complete?: boolean;
  putMutations?: readonly StoredMutation[];   // upserts by id; an existing id keeps its place
  dropMutations?: readonly string[];          // applied after putMutations
}

interface SyncStorage {
  load(): Promise<StoredAccount>;
  /** All of it or none of it. */
  commit(c: Commit): Promise<void>;
  /** Deletes rows, cursor, mutations and meta (sign-out). Runs after writes already issued; final: later commits and setMeta reject. */
  erase(): Promise<void>;
  /** Small per-account values (client_id, server_id); null when unset. */
  meta(key: string): Promise<string | null>;
  setMeta(key: string, value: string): Promise<void>;
}
```

`memoryStorage()` and the web's IndexedDB storage are the shipped implementations;
`storage.contract.ts` (`describeStorageContract`) is the suite every implementation runs.
Phase 3 adds the reminder schedule to `Commit` (below) and phase 4 a `kind` on
`StoredAccount`. Closing a database is not on `SyncStorage`: it is
`OpenedStorage.close()`, which the host returns from `openStorage()`.

### Opening storage

`Host.openStorage()` is called once per page, before anything writes. It rejects when
there is nothing to open (no stored key and no network, signed out, or an invalid
server id), and the app then shows its sign-in or load-failure screen. What it returns
(`OpenedStorage`, in `host.ts`) is the storage plus what the app needs to start from it:

- `saved` is what was on disk, for the app to hydrate from before it contacts the server.
  An offline open (`offline: true`) starts from a stored key with no network answer.
- `keyCheck` settles once the stored key and server have been checked against the
  network: `same`; `rekeyed` (a new sign-in to the same server: the outbox moved to the
  new key and the rows, cursor, `complete` flag and saved deadlines were dropped, so
  `saved` is stale);
  `wrong_server` (the database belonged to another server: it was destroyed with its
  unsent edits, counted in `unsent`, and the new server's database opened when
  `switched`); `unchecked` (no answer); `failed` (the old key and data are kept for the
  next start). After an offline open it stays pending, so the page calls `recheck()`
  when the network returns instead of awaiting it.
- `acknowledgeWrongServer()` ends the refusal of writes that follows a `wrong_server`
  switch. The page calls it once it has dropped everything it showed or queued from the
  old server.
- `close()` hands the database to another tab (the web's one-active-tab rule) after
  every call already made, keeping what is stored.

The web's key is the BFF's per-session `data_key`; it never reaches `src/sync`.

The rules this interface carries:

- **Start from disk.** `load()` returns the rows, the cursor and the outbox. The app
  hydrates `MirrorStore` from the rows and the outbox from the mutations, renders, and
  only then contacts the server. `MirrorStore` stays the in-memory read model, because
  the views read it synchronously through `useSyncExternalStore`; the storage is behind
  it, not instead of it.
- **One page, one transaction.** `pullAll` commits each feed page together with its
  cursor, then applies the page to `MirrorStore` (potem-apple HANDOFF, "Change feed").
  A full sync's clear goes in the same transaction as its first page, never alone: a
  crash between a separate clear and the first page would leave an empty database. A
  pull interrupted during a full sync leaves `complete` false. The next start does not
  resume from the stored cursor: it begins the full sync again from a null cursor, and
  until it finishes the app shows the sync as still loading rather than presenting a
  partial list as the whole.
- **A 410 discards local data and runs a full sync.** Unsent mutations survive it, as
  they do in memory today ("pending edits survive a 410 resync"). The discard is the full
  sync's first commit with `reset: true`, which deletes rows and keeps mutations; there is
  no separate `wipe()`. `erase()` is the sign-out call and deletes everything. An
  implementation orders it after every write already issued, by queuing it behind open
  transactions or aborting them, so nothing an earlier commit wrote survives it.
- **Every feed row is stored,** whatever its kind: `theme_image` and `app_settings` rows
  too, so a restart shows the same app as the session before it.
- **One database per account,** named after `server_id` from `GET /sync/info` (SYNC-API
  section 14.2). The host opens it and hands the app one `SyncStorage` through
  `Host.openStorage()`; the app never asks for a database by id. `server_id` is a UUID today
  (`IndexCore.syncInfo`); Rust still checks the name against `[A-Za-z0-9-]{1,64}` before
  using it in a path.
- **Unsent mutations keep their ids across restarts.** The outbox writes a mutation with
  its id and `at` before it may be sent, and sends only mutations whose write has
  committed. A retry after a restart is then the same mutation, and the server answers
  `duplicate` if it already applied it (SYNC-API section 5.4). The original `at` stays,
  so an edit made offline loses, field by field, to a newer edit made elsewhere
  (section 6). The server keeps applied ids for 30 days; an edit left unsent longer than
  that whose first attempt reached the server could be applied twice, so the app shows
  unsent edits older than a week as needing attention.
- **Applied, waiting for a pull.** A mutation the server answered but whose pull hasn't
  landed is stored as `applied`. After a restart it stays in the overlay until the first
  pull succeeds, as it does in memory.
- **The reminder schedule is stored, not computed by whoever shows it.** The
  `ReminderScheduler` on each platform runs when no page is loaded (an Android alarm
  after a reboot, a Windows process started at login), so it can't ask the page. With
  every commit that changes tasks, the engine writes, in the same transaction, the
  reminders for the tasks it touched: each open task whose `reminder.on` is true and
  whose `reminder.at` is in the future gives one `DueReminder`, computed with the overlay
  applied, so an unsent edit that moves a reminder moves the alarm too. Completing or
  deleting a task removes its row. The scheduler reads the table and arms the next ones;
  Rust tells it when a commit changed the table.
- **One writer at a time.** While a page is loaded, it is the only writer: it holds the
  mirror the commits must agree with. A background pull with no page loaded (Android,
  under "Background and resume") is done by Rust alone, which can apply feed rows
  without interpreting them because the schema below is generic. It also recomputes the
  reminder rows for the tasks it pulled, by a Rust copy of the rule above held to the
  TypeScript one by shared test cases (the pattern the web engine already uses for a
  body's plain text), and leaves alone the rows of tasks that have unsent edits; the page
  stores that set of task sids in `meta` whenever the outbox changes.

The engine changes this needed are in: `pullAll` takes a storage and commits each page
before `applyPage`. `createOutbox` writes each mutation's state (unsent, applied, drop)
through one ordered chain and accepts an `initial` stored outbox. A failed mutation write
doesn't block sending: the outbox reports it and sends anyway. A restored `initial`
outbox sends without user action. Both keep working with the in-memory implementation,
so the web's behaviour doesn't change.

The desktop schema stays generic so that task logic stays in TypeScript, in one engine:
an `entities` table of `(kind, id, data_json)`, an `outbox` table of
`(seq, id, state, mutation_json)`, a `reminders` table of
`(task_sid, at, title, list_name)` indexed by `at`, and a `meta` table. Apart from the
reminder rule, Rust doesn't interpret task fields, and search stays the engine's local search over the in-memory mirror (SYNC-API
section 4.10), so the database needs no full-text index. Each command runs one SQLite
transaction. The files live under `DataDir` ("Platform boundaries").

**Encryption at rest is left to the platform,** as the Apple apps do: they don't encrypt
their GRDB database themselves either. On Windows that is the profile's file
permissions plus BitLocker or device encryption where the machine has it; on Android,
the app sandbox plus the phone's file-based encryption. Encrypting the database inside
the app (SQLCipher, with its key in the `SecretStore`) is a deferred option, not a plan.
Weigh it carefully before taking it up: it guards a copied file on a machine without
disk encryption, but not against malware running as the same user, which can read the
key as easily as the file, and it adds a native dependency and a key that, if lost,
makes the database unreadable.

Windows has no native way to keep the database from other programs running as the
same user, so storing the key somewhere else doesn't fix that. DPAPI decrypts for any
process of that user. Credential Manager hands any of them the user's generic
credentials. An MSIX package's data folder restricts what the packaged app can reach,
not what other processes can read there. Personal Data Encryption ties files to Windows
Hello, but it needs Windows 11 Enterprise or Education on an Entra-joined machine, and
it protects files only while the user is signed out or locked. Malware running as the
user can also read the refresh token in the `SecretStore`, which reaches the server's
full copy of the data, so encrypting the local copy wouldn't change what it can get.

**Possible later option: require Windows Hello to open.** Approved as a possible
feature, not for any phase yet. With it on, the database key is derived from a Windows
Hello credential (`KeyCredentialManager`): each launch shows a Hello prompt (face,
fingerprint or PIN), and the key exists only after the owner passes it. It protects the
file while the app is closed, including from programs running as the user. While the
app is open the data is as readable as without it. It would be opt-in, because every
launch costs a prompt and SQLCipher adds a native dependency. Check two points before
building it: that a Hello credential made by an MSIX-packaged app can't be used by
other programs, and how the app recovers when the Hello credential is reset (re-sync
from the server for a server account; a local-only account has no other copy, so it
would need an export or a recovery key first).

**Rust commands or the SQL plugin.** `tauri-plugin-sql` would let the page run SQL
directly. The shell uses its own `rusqlite` commands instead: the page can then only
make the writes the interface names, the file path comes from `server_id` in Rust
rather than from the page, and the commit rules (page plus cursor, clear plus first
page) are enforced in one place.

**Local accounts.** A local-only account (phase 4) is a `StoredAccount` with
a `kind` of `"local"` (added then), the reserved `server_id` `local` as the Mac app uses, no cursor, and
`complete` true. Its engine commits each edit's resulting rows, their reminders, and the
mutation's removal in one `Commit`, which the interface already allows.

## Background and resume

Assume the socket and the timers stop whenever the app isn't in front. Windows suspends
nothing for a tray app, but the machine sleeps, the network changes, and WebView2 may
throttle timers in a hidden window; Android stops the process's work in the background
and can kill it. So **a pull on resume is the normal path, on both platforms**, and the
socket only shortens the wait while the app is in front:

- On window focus, on `visibilitychange` to visible, on `online`, and on the shell's
  resume event (Windows wake from sleep; Android's activity resume), the page pulls
  once (`loader.pullAfter`) and flushes the outbox. `watchFocus` and `watchOnline`
  already do part of this on the web.
- The push client reconnects as it does after any drop; its `hello` pulls again only if
  the cursor moved.
- Nothing assumes a timer kept running: the session's refresh and the outbox's backoff
  are recomputed from the clock on resume.

On Android, periodic background sync is WorkManager work through a small Kotlin plugin
(`BackgroundSync`): a headless pull by Rust, as "Storage" describes, then a reschedule
of the reminders it changed. WorkManager's shortest period is 15 minutes, and Android
decides when the work actually runs
([alarms and background work](https://developer.android.com/develop/background-work/services/alarms/schedule)).
It doesn't send unsent edits: those wait for the page, whose outbox owns the retry and
rejection rules.

Instant updates while the app is closed would need the server to push through Firebase
Cloud Messaging. That is a later server phase, the Android counterpart of SYNC-API
section 7.4's Apple push: a second `ChangeNotifier` that sends a data message to each
registered device without an open socket, registered by the same planned
`POST /api/v1/devices`, so the app wakes and pulls. Section 7.4 describes only APNs
today; FCM would be added beside it. Reminders don't depend on it: they are local alarms
from synced data.

## Windows behaviour

The app keeps Potem's look and adopts Windows conventions for how it behaves.

**Title bar: try a custom-drawn one, keep the native one as the fallback.** The app
tries a title bar drawn by the page that looks like the Mac app's: Potem's colours, with
the toolbar's content sharing the bar. It stays if it holds up in use; the owner decides
after seeing it, so it isn't a requirement yet. The fallback is the native title bar
with its theme set to follow Potem's light or dark setting.

Looking like the Mac app doesn't excuse it from behaving like Windows. A custom bar must
still do all of this:

- **Snap Layouts.** On Windows 11, hovering the maximize button shows the snap layout
  picker. Windows offers it only to a window whose maximize button answers the
  `WM_NCHITTEST` hit test with `HTMAXBUTTON`, which an HTML button can't do on its own.
- **Drag and double-click.** Dragging the bar moves the window, including dragging to a
  screen edge to snap it; double-clicking toggles maximize.
- **The system menu.** Alt+Space, and right-click on the bar, open the window menu
  (Restore, Move, Size, Minimize, Maximize, Close).
- **Caption buttons.** Minimize, maximize or restore, and close, on the right in that
  order; hit areas that reach the window's top edge and, when maximized, the screen's top
  corner; hover and pressed states; and keyboard focus and accessible names.
- **Resize edges** all round the window, as the native frame has.

What Tauri 2 offers: `decorations: false` removes the native frame, an element marked
`data-tauri-drag-region` drags the window, and the window API's `minimize`,
`toggleMaximize`, `close` and `startDragging` drive custom buttons
([window customization](https://v2.tauri.app/learn/window-customization/)). Tauri's
own documentation says nothing about Snap Layouts. Third-party plugins add them with a
native overlay on the maximize button that answers the hit test:
[`tauri-plugin-decorum`](https://lib.rs/crates/tauri-plugin-decorum) (whose last release
lib.rs lists as September 2024), its fork
[`tauri-plugin-frame`](https://github.com/clarifei/tauri-plugin-frame), and
[`tauri-plugin-snap-layout`](https://docs.rs/crate/tauri-plugin-snap-layout/latest).
I haven't confirmed how well any of them work or whether they are maintained. I also
couldn't confirm that the system menu opens on Alt+Space or on a right-click of a
`data-tauri-drag-region`, or that dragging to an edge snaps; if they don't, the shell
opens the system menu itself (`GetSystemMenu` and `TrackPopupMenu`) and the trial
compares the result with the native bar. Test all five items above on Windows 11 and
Windows 10 before keeping the custom bar.

**Right-click menus.** Turn off WebView2's default context menu (Back, Reload,
Inspect) everywhere except editable text, where the native menu keeps Cut, Copy, Paste
and spelling suggestions. Task rows, lists and steps get Potem-styled menus that behave
like Windows menus: they open on right-click, Shift+F10 and the Menu key; arrow keys
move through them; Enter chooses; Esc closes; they flip at screen edges. The same menus
serve the web client.

**Keyboard.** The shortcut table takes the platform's modifier: Ctrl on Windows where
the Mac uses Cmd. Shortcuts the app defines must not collide with WebView2's browser
keys (Ctrl+F find, Ctrl+P print, Ctrl+R and F5 reload, Ctrl+plus and minus zoom). Turn
those off through `CoreWebView2Settings.AreBrowserAcceleratorKeysEnabled`. I couldn't
confirm that Tauri 2 exposes this in its config; if it doesn't, the shell sets it
through the window's WebView2 handle (`with_webview`). Proposed defaults: Ctrl+N adds a task, Ctrl+F
focuses search, Delete deletes the selected task after confirmation, F2 renames,
Ctrl+Q or Alt+F4 quits.

**Scrolling.** Keep visible scrollbars, styled to Potem but present: Windows users
scroll with them. Precision touchpad and mouse wheel scrolling come from WebView2;
don't add momentum or elastic effects.

**Focus.** Every control shows a focus ring for keyboard use (`:focus-visible`), Tab
order follows the layout, and closing a menu or dialog returns focus to what opened it.
When the window gains focus, the app pulls, as the web page does on `focus`
(`watchFocus`).

## Where the web app's behaviour differs

- **Sign-in.** The web links to `/auth/login`. The desktop shows a sign-in screen with
  the server URL field and runs the flow above.
- **Sign-out** removes the account and its database on the desktop (above). The web
  deletes its database and key, and keeps a sign-out the server didn't hear pending in
  prefs until the next start online sends it, because the browser still holds the
  session cookie.
- **Idle timeout.** The web signs out after `idle_minutes` without activity, because a
  browser may be shared. The desktop has no idle sign-out: the Windows lock screen
  covers an unattended machine, and the refresh token's 14-day slide bounds a forgotten
  one.
- **Leave-page warning.** The web asks before unloading only when leaving would lose
  something (`warnOnLeave` in `editing.ts`): an edit box holding unsaved text, an upload
  the server hasn't answered, or an unsent edit storage doesn't hold yet (all unsent
  edits, on memory storage). In phase 1 the desktop does the same on the window's
  close request, because its outbox is still in memory. From phase 2 unsent edits are on
  disk, so only an edit box holding unsaved text needs handling: on Quit the app asks
  open editors to save into the outbox, which they can do because the page is still
  running, then exits.
- **Hidden page.** The web closes the push socket after 5 minutes hidden. The desktop
  keeps it open while the window is hidden in the tray, so reminders reflect changes
  made on other devices; an idle socket is cheap for the server (SYNC-API section 7.2).
  `watchLive` takes the hidden-close delay as an option, `null` on the desktop.
- **Several tabs.** The web coordinates tabs through a Web Lock and a BroadcastChannel.
  The desktop allows one instance (`tauri-plugin-single-instance`); a second launch
  brings the existing window forward.
- **Timeouts.** The web wraps every request with a 30-second timeout (`withTimeout`).
  Rust applies the same limit to each command's request.

## Phases

### Phase 0: interfaces in `workers/web`

Delivers the seams, with no change in web behaviour. Shipped.

Changes in `workers/web`:

- `src/app/host.ts` with `Transport`, `Session`, `Prefs` and `Host`. `api.ts`,
  `session.ts` and `download.ts` become the web host's implementation (`web-host.ts`
  builds it); `main.tsx` builds the web `Host` and passes it to the app.
  `host-boundary.test.ts` holds every other app file to it.
- `App.tsx`'s socket and sign-in link, and `model.ts`'s `attachmentHref`, go through
  the `Host`.
- `src/sync/storage.ts` with the interface, `memoryStorage()` and its contract suite;
  `pullAll` and `createOutbox` take it.
- `watchLive` takes the hidden-close delay as an option (`Host.hiddenSocketCloseMs`).
- `src/hosts/tauri-boundary.test.ts`: nothing outside `src/hosts/tauri` imports it or
  `@tauri-apps/*`, and nothing in it imports `src/bff` or `src/hosts/cloudflare`. It
  passes with the folder absent.

Changed in phase 0 from the sketches this document first held:

- No `wipe()` that keeps mutations. A 410's discard is the full sync's first commit with
  `reset: true`. `erase()` deletes everything, mutations and meta included, and is final
  for the instance.
- Every feed row is stored whatever its kind, `theme_image` and `app_settings` included.
- `themeImageUrl` and `meta`/`setMeta` are in now. `Commit.reminders` and `DueReminder`
  (phase 3) and `StoredAccount.kind` (phase 4) wait for the phases that define them.
- Attachments go through the host by id: `attachmentUrl`, `saveAttachment`,
  `previewAttachment`. There is no `openAttachment`.
- `Prefs` keeps the `Storage` method names: `getItem`, `setItem`, `removeItem`.
- `Host.openStorage()` returns one `SyncStorage` the host opens, not `storage(serverId)`.
- A failed mutation write doesn't block sending; the outbox reports it and sends anyway.
  A restored `initial` outbox sends without user action.
- `Session.watch()` carries the web's idle sign-out, and `hiddenSocketCloseMs: null`
  keeps a hidden page's socket open.
- The sign-out rules are part of the interface ("The seams"): the host seals the mirror
  before the listeners run, `api` and `uploadAttachment` throw `SignedOutError` after
  sign-out, and sign-in after sign-out needs a fresh page or app state.
- The outbox waits until its write chain stops growing before it takes a batch, so an
  edit enqueued during the wait is sent only after its own write commits.

Done when every existing web test passes unchanged in meaning, the engine's boundary
test still passes, and the web client deployed to the test server behaves as before.

### Phase 1: the trial

Delivers a Tauri window on one of the owner's Windows machines, signed in directly to
the test server, with live sync and edits. It is built and run on that machine
(`tauri dev` against the Vite dev server, then `tauri build`).

Changes:

- `apps/tauri/`: the shell with sign-in, the Windows platform traits, the transport and
  socket commands, the path allowlist and the host pin.
- `src/hosts/tauri/`: the desktop `Host`, with in-memory storage.
- A second Vite entry for `dist-desktop`.

Done when the person can sign in with a typed server URL, the window shows the account's
lists and tasks, edits made in the window reach the server, edits made on another device
appear within seconds through the socket, signing out revokes the grant, and no token
appears in the webview's storage, the page's memory, or any log. Tests create only tasks
whose title starts with `[potem]`, on the test server, never production.

### Phase 2: persistence and offline start

Delivers an app that starts without a network.

Changes: the SQLite storage commands; the desktop `Host.storage` over them; the
"syncing" and "offline" states in the UI; a count of unsent edits and a per-task
indicator for each unsent one, both from `outbox.unsent()`.

Done when the app, started with no network, shows the last mirror; edits made offline
appear at once, survive a restart and are sent when the network returns (`watchOnline`
already flushes on `online`); a 410 discards local data and resyncs; and a crash during
a pull never leaves a page applied without its cursor.

### Phase 3: a Windows app people install

Delivers reminders, the tray, Open at Login, a global quick-add shortcut, MSIX
packaging, and distribution through the Microsoft Store with the Store's signing and
updates.

- **Reminders.** The Windows `ReminderScheduler` reads the `reminders` table
  ("Storage") and hands each upcoming reminder to Windows as a scheduled toast
  (`ToastNotifier.AddToSchedule`), so reminders fire while the app is closed. That is
  why the app ships as MSIX: Microsoft's documentation lists toast notifications among
  the features that need package identity, and says unpackaged apps don't have it
  ([packaging overview](https://learn.microsoft.com/windows/apps/package-and-deploy/packaging/)),
  and the legacy
  [`CreateToastNotifier` remarks](https://learn.microsoft.com/uwp/api/windows.ui.notifications.toastnotificationmanager.createtoastnotifier)
  say "Desktop apps cannot schedule a toast". The newer
  [Schedule an app notification](https://learn.microsoft.com/windows/apps/develop/notifications/app-notifications/app-notifications-scheduled)
  page describes scheduling for packaged apps, and notes that a scheduled toast is
  dropped if the machine stays off more than 5 minutes past its time; at start the app
  shows once any reminder missed in the last few hours. Rescheduling replaces the
  scheduled toasts from the table whenever a commit changes it, using each task's sid as
  the toast tag so a moved reminder replaces the old one. `tauri-plugin-notification`
  isn't enough on its own: its desktop code ignores scheduling ("the scheduling and
  grouping options are ignored", in its
  [desktop source](https://docs.rs/crate/tauri-plugin-notification/latest/source/src/desktop.rs)),
  so the shell calls the WinRT API through the `windows` crate. Package identity is
  still the right reason for MSIX, though not the only way to get it: a sparse package
  (packaging with external location) gives an NSIS- or MSI-installed app identity
  without moving it into MSIX. MSIX is chosen because it also brings the Store's
  signing and updates (below). Two things to check: whether Outlook raises its own
  reminders for the same To Do tasks, which would double them, and how a toast click
  reaches the app to open the task (with package identity, through the manifest's
  activation; I haven't confirmed the details for a Tauri app).
- **Tray and close-to-tray.** Tauri's tray icon support, with a menu: Open, Quick add,
  Quit. Closing the window hides it; Quit exits.
- **Open at Login.** `tauri-plugin-autostart`, off by default, switched in settings.
- **Global quick-add.** `tauri-plugin-global-shortcut` opens a small always-on-top
  window. It sends the new task to the main window's engine over a Tauri event rather
  than running a second engine, so there is one outbox per account.
- **Packaging: MSIX.** Tauri 2's bundler builds MSI (WiX) and NSIS installers, not
  MSIX. A Tauri maintainer pointed native MSIX to Tauri 3
  ([tauri issue 4818](https://github.com/tauri-apps/tauri/issues/4818)). The packaging
  step is therefore separate: build with `tauri build`, then package the executable and
  assets with Microsoft's `winapp` CLI, which has a Tauri guide (`winapp init` writes the
  `Package.appxmanifest`, `winapp pack` builds and signs the `.msix`;
  [winapp CLI with Tauri](https://learn.microsoft.com/windows/apps/dev-tools/winapp-cli/guides/tauri)).
  `makeappx` from the Windows SDK does the same by hand. Build one package per
  architecture (x64, Arm64) and bundle them. Phases 1 and 2 keep using `tauri build`'s
  NSIS output on the owner's machines; MSIX starts here. Under MSIX, check three things
  the unpackaged build didn't need: Open at Login uses the manifest's startup task
  rather than a registry entry, Credential Manager behaves as before, and writes under
  `%LOCALAPPDATA%` land in the package's own data folder, which uninstalling removes.
- **Distribution: the Microsoft Store only, at first.** The public gets the app from
  the Store and nowhere else. The Store re-signs an MSIX submission with a Microsoft
  certificate and delivers its updates
  ([MSIX package requirements](https://learn.microsoft.com/windows/apps/publish/publish-your-app/msix/app-package-requirements)),
  so the start needs no Azure Artifact Signing subscription (about $10 a month), no
  certificate, no `.appinstaller` feed and no updater in the app. `tauri-plugin-updater`
  isn't used: it updates NSIS and MSI installs, not MSIX. For the record, the Store also
  lists Win32 apps submitted as an MSI or EXE installer, but those must be signed by the
  publisher, download from the publisher's own versioned URL and update themselves
  ([distribution paths](https://learn.microsoft.com/windows/apps/package-and-deploy/choose-distribution-path)),
  so MSIX is what makes the Store route need no signing service.
- **Store account.** An individual developer account, opened through
  `storedeveloper.microsoft.com` with a government ID and a selfie, has no registration
  fee; the old $19 fee is waived in that flow
  ([individual registration](https://learn.microsoft.com/windows/apps/publish/whats-new-individual-developer)).
  Company accounts are now free too in their new flow, which waives the earlier $99 fee
  ([company registration](https://learn.microsoft.com/windows/apps/publish/whats-new-company-developer)),
  so the one-time company fee no longer applies. An individual account can't later be
  converted to a company account; publishing under a company name would need a new
  account ([open a developer account](https://learn.microsoft.com/windows/apps/publish/partner-center/open-a-developer-account)).
  I couldn't find the date each fee was dropped. The account waits on the owner choosing
  its email address.
- **WinGet.** WinGet installs Store apps through its built-in `msstore` source, using the
  Store's product ID as the package ID, for example
  `winget install <Store ID> -s msstore`
  ([winget install](https://learn.microsoft.com/windows/package-manager/winget/install)).
  No manifest in the community repository is needed. (WinGet doesn't require MSIX in
  general: it also installs EXE, MSI, NSIS, Inno and other installers;
  [WinGet](https://learn.microsoft.com/windows/package-manager/winget/).)
- **Test builds on the owner's machines.** Sign the MSIX with a self-signed certificate
  whose subject equals the manifest's `Publisher`, and trust it on each test machine.
  Use the `Publisher` value Partner Center assigns to the reserved app name, so test and
  Store builds share one identity. With the `winapp` CLI
  ([signing guide](https://learn.microsoft.com/windows/msix/package/sign-msix-package-guide),
  [winapp security guidance](https://learn.microsoft.com/windows/apps/dev-tools/winapp-cli/security)):

  ```powershell
  # Once, on the build machine
  winapp cert generate --manifest .\Package.appxmanifest --output .\devcert.pfx --export-cer --password <strong password>
  winapp pack .\dist --cert .\devcert.pfx --cert-password <strong password>

  # Once per test machine, as administrator: trust the public certificate only
  Import-Certificate -FilePath .\devcert.cer -CertStoreLocation Cert:\LocalMachine\TrustedPeople
  ```

  Then double-click the `.msix`, or run `Add-AppxPackage`. Copy only the `.cer` to test
  machines, never the `.pfx`, and keep the `.pfx` out of the repository: a machine that
  trusts the certificate installs anything signed with it. Remove the certificate from
  `TrustedPeople` when a machine stops being a test machine.
- **Later option: direct download from potemlist.com.** Offering the MSIX outside the
  Store would need four things. First, a publicly trusted signature, most cheaply from
  Azure Artifact Signing (formerly Trusted Signing), which signs MSIX through SignTool and
  is open to organizations in the USA, Canada, the EU and the UK with three or more years
  of tax history, and to individuals in the USA and Canada
  ([signing an MSIX package](https://learn.microsoft.com/windows/msix/package/signing-package-overview)).
  Second, patience with SmartScreen: a new publisher's downloads show warnings until
  reputation builds, which Microsoft says typically takes several weeks. Third, an update
  path: an `.appinstaller` file published with each release, which Windows checks.
  Fourth, the same signature on the package served by WinGet's community repository, if
  it is listed there as well.

Done when a self-signed test MSIX installs on the owner's test machines, the Store
listing is live and installs (including through `winget ... -s msstore`), reminders fire
on time with the app quit and after a reboot, a Store update reaches an installed copy,
and Open at Login and the quick-add shortcut work after a reboot.

### Phase 4: local mode

Delivers a local-only account: tasks kept only on the device, with no server and no
sign-in. It is planned. The work is a TypeScript port of SyncKit's `LocalEngine` and
`NextOccurrence`, in `src/sync`, so the web client could offer it too, and the account
uses the storage design's `kind: "local"` (see "Local accounts" under "Storage").

Local mode is the app's own mode, as in the Apple apps. It is not the server's
standalone mode (`SYNC_SOURCE=standalone`), where a Potem server keeps the data without
Microsoft To Do and an app still signs in to it and syncs.

The work in this phase:

- On first start, the local account gets the Tasks list and the settings entity that
  smart-list themes live in.
- An edit applies to the stored rows and leaves the outbox in the same commit, since
  there is nowhere to send it. The overlay's `applyOptimistic` already computes an
  edit's effect on a task; the local engine uses it to produce the rows it commits.
- Completing a repeating task does what To Do does: the completed task keeps its date
  and loses the repeat, and a copy, open again with its steps unchecked, carries the
  repeat to the next date `NextOccurrence` computes, for every Graph pattern type.
- No attachments and no live updates; the capabilities say so, as `LocalEngine`'s do.

The port reuses SyncKit's tests as its test cases, so the two engines agree. Done when
those cases pass in TypeScript and a local account survives restarts.

### Phase 5: Android later

Delivers Potem on Android phones, after Windows has shipped. It uses Tauri 2's Android
target with the same `apps/tauri` crate, the same `src/hosts/tauri` page code and the
same web UI. The Android implementations of the platform traits, the Android redirect,
background sync and the stored reminder schedule are described in the sections that own
them. What is specific to Android:

- **Kotlin plugins.** Three small ones under `apps/tauri/plugins/`: the Keystore-backed
  `SecretStore`, the `ReminderScheduler` (exact alarms, a boot receiver, and the
  notification channel), and `BackgroundSync` (WorkManager). Each exposes a narrow Rust
  interface; none of them is called from the page.
- **Reminders.** Exact alarms need the "Alarms & reminders" special access:
  `SCHEDULE_EXACT_ALARM` is not pre-granted to fresh installs targeting Android 13 or
  higher, the person grants it in system settings, and either the person or the system
  can revoke it, which cancels every exact alarm
  ([schedule alarms](https://developer.android.com/develop/background-work/services/alarms/schedule)).
  So the app checks `canScheduleExactAlarms()` before arming, explains and links to the
  settings screen (`ACTION_REQUEST_SCHEDULE_EXACT_ALARM`) when reminders are first
  used, re-arms everything on `ACTION_SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED` and
  on `BOOT_COMPLETED` (alarms don't survive a reboot), and falls back to inexact alarms
  (`setAndAllowWhileIdle`) while access is refused. `USE_EXACT_ALARM` is granted
  automatically but limited to alarm-clock and calendar apps under a Google Play policy;
  don't count on a task app qualifying. Android 13 and higher also asks for the
  notification permission at runtime.
- **The back button and gestures.** System back closes the detail pane, then the list,
  then leaves the app, matching the one-pane navigation below. Long-press opens the same
  context menus that right-click opens on Windows.
- **Phone layout.** See "Phone layout: what to build now".
- **Distribution.** Google Play is the target, but not necessarily the first step: the
  app must also build and run outside Play, installed over ADB or as a sideloaded APK,
  so testing can start before a Play account exists. The Play account and the paid
  Apple developer account both wait on the owner choosing their email address. Google
  Play charges a one-time $25 registration fee, and Google's
  developer verification now reaches apps installed outside Play: from September 30,
  2026 it is enforced for installs from participating stores in Brazil, Indonesia,
  Singapore and Thailand on certified devices running Android 8 or higher, with a
  global rollout in 2027; outside Play, the Android Developer Console's full account
  also costs $25, a limited distribution account shares an app with up to 20 devices
  without a fee or ID, and installs through ADB need no verification
  ([developer verification](https://developer.android.com/developer-verification),
  [FAQ](https://developer.android.com/developer-verification/guides/faq)). The rollout's
  2027 dates for regions and stores outside that first list aren't published as of this
  writing, and I didn't re-check Play's current closed-testing requirement for new
  personal accounts before a first production release; check both when this phase
  starts. Registration ties the package name to a signing key, so pick both once and
  keep the key safe: a lost key can't register the package again.
  An app installed outside Play has no automatic updates (Tauri's updater covers desktop
  only), so builds outside Play are for testing; Play delivers updates once the app is
  there.
- **Testing.** The Android emulator runs on the owner's Apple silicon Mac (an arm64
  system image), installed over ADB, so verification doesn't apply during development.
  A real phone is borrowed for the parts an emulator can't settle: exact alarms through
  Doze and a reboot, the Auth Tab or Custom Tab sign-in with the device's own browser,
  background sync under a real battery manager, and touch on a real screen. Tests use the
  test server and the `[potem]` title prefix, as on Windows.
- **Fallback: Capacitor.** If Tauri's Android target proves rough in the first weeks
  (build tooling, WebView behaviour, plugin gaps), Capacitor around the same web UI is
  the fallback. It replaces the Rust shell with Kotlin plugins, so the shell's core
  (transport, refresh, socket relay, storage commands, allowlist) is written again for
  Android; the page doesn't change, because of the rule in "The seams".

Done when the app on a real phone signs in to the test server, starts offline from its
database, shows reminders on time with the app swiped away and after a reboot, and
picks up changes made elsewhere within one background period or at once on resume.

### Phone layout: what to build now

The web UI is desktop-first, but below 900 px it already shows one pane at a time
(`styles.css`). The iPhone app is the reference for a narrow layout. These are cheap to
build in the web client now and save rework on Android:

- Touch targets of at least 44 by 44 CSS pixels on rows, checkboxes and buttons in the
  narrow layout.
- No action that needs hover: anything a hover reveals is also reachable by tap or
  long-press.
- `env(safe-area-inset-*)` padding on the fixed edges, and the viewport meta tag's
  `viewport-fit=cover`.
- The add-task field stays visible above the on-screen keyboard, by sizing to
  `visualViewport` rather than `100vh`.
- Navigation between panes goes through browser history, so system back (and the
  browser's Back on the web) moves one pane back.

Larger pieces, such as swipe actions on rows and a bottom sheet for task details, wait
for phase 5.

## Server changes

- **Windows, only behind Cloudflare Access:** loopback redirect URIs in
  `ACCESS_HANDOFF_REDIRECT_URIS` match on any port (see "Sign-in").
- **Android, with the recommended App Link:** none, if `assetlinks.json` lives on the
  app's own callback domain. Serving it from a Potem server instead needs a small
  configuration-driven route, like `apple-app-site-association`.
- **Android, with a custom scheme instead:** `allowPrivateUseRedirectUris` turned on,
  and SYNC-API section 8 revised.
- **Later, for instant updates while the app is closed:** an FCM `ChangeNotifier` and
  device registration, beside the planned Apple push (SYNC-API section 7.4).

Everything else uses the sync API as it is.
