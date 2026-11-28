# Potem for Windows: design

Status: design only, nothing is built. Written 2026-11-28.

Potem for Windows is a Tauri 2 app: a Rust shell around the system WebView2, running the
web client's React app (`workers/web/src/app`) and its TypeScript sync engine
(`workers/web/src/sync`). It looks like Potem, as the Mac app and the web client do, and
behaves like a Windows app. It works offline and syncs with a Potem server. A local-only
mode, with no server, is undecided; the storage design leaves room for it.

This document is for the developer who builds it. It covers where the code lives, the
seams the web client needs, how the Rust shell takes the place of the web client's
backend-for-frontend (BFF), sign-in, storage, Windows behaviour, and the build phases.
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
(web and Windows). Anything Windows needs from the engine goes into `src/sync`, so the
web client gets it too.

## Where the code lives

| Path | What it holds |
| --- | --- |
| `workers/web/src/sync/` | The engine, unchanged in kind: host-free, plus the storage interface (below). |
| `workers/web/src/app/` | The React app, plus the host interfaces (`host.ts`) it is given at start. |
| `workers/web/src/hosts/tauri/` | The desktop host's page side: the Transport, Session, socket and storage implementations over Tauri commands, and the desktop entry (`index.html`, `main.tsx`). |
| `apps/desktop/` | The Rust shell: `Cargo.toml`, `src/`, `tauri.conf.json`, `capabilities/`, icons. |

The page-side code goes under `workers/web/src/hosts/`, next to `hosts/cloudflare`,
because that folder already means "the code that knows one runtime". The Rust crate does
not go under `workers/`: ROADMAP section 12 keeps one folder there per Worker, and the
crate is not a Worker. It has its own toolchain (Cargo, a Windows build machine), its own
version and its own release cycle. It stays in this repository for the reason section 12
gives for the web client: it uses `src/app` and `src/sync` as source, so a contract
change and every consumer land in one commit.

`hosts/tauri` is page code, so it compiles under `workers/web/tsconfig.json` (DOM, JSX),
not `tsconfig.worker.json`. A boundary test, like the existing ones, holds these rules:

- `src/app` and `src/sync` import nothing from `src/hosts/tauri`.
- `src/hosts/tauri` imports nothing from `src/bff` or `src/hosts/cloudflare`.
- Only `src/hosts/tauri` imports `@tauri-apps/api`.

Tauri's `build.frontendDist` points at `workers/web/dist-desktop`, built by a second Vite
entry (`src/hosts/tauri/index.html`). The web build and its wrangler deploy don't change.
`@tauri-apps/cli` and `@tauri-apps/api` join the root `package.json` as development and
runtime dependencies. The desktop app gets its own version and CHANGELOG, tagged
`desktop-vX.Y.Z`, as section 12's versioning rule asks for each deployable.

## The Rust shell plays the BFF's role

On the web, the BFF holds the tokens in a sealed cookie, so page JavaScript never sees
them and an injected script can't steal them. The desktop app keeps that property by
moving the same job into Rust:

- Rust holds the access token, the refresh token and, on servers behind Cloudflare
  Access, the Access token. They live in Windows Credential Manager and in Rust memory,
  never in files, logs, webview storage or an IPC message to the page.
- Rust attaches `Authorization: Bearer` (and `cf-access-token` when there is one) to
  each request, and only to the account's own origin. This is the host pin the server's
  Graph clients use (`assertGraphUrl`), applied to the server.
- Rust refreshes the access token, with the same `resource`, before it expires and once
  after a 401. Refreshes are single-flight: one refresh runs at a time, and requests
  waiting on it reuse its result. Refresh tokens rotate, so Rust writes the new refresh
  token to Credential Manager **before** it uses the new access token. If that write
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
Credential Manager protects the tokens from other Windows users and from a copied disk;
it does not protect them from malware running as the same user, which can read any
generic credential that user owns.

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
// workers/web/src/app/host.ts (sketch)

/** Sync API access. `path` is the path after /api/v1/, with its query. */
interface Transport {
  api(path: string, init?: { signal?: AbortSignal; method?: "POST"; body?: string }): Promise<Response>;
  /** POST /api/v1/attachments (SYNC-API 5.6). */
  uploadAttachment(req: { taskSid: string; sid: string; name: string; file: UploadSource }): Promise<Response>;
  /** Save or open an attachment the person clicked. */
  openAttachment(id: string, name: string): Promise<void>;
  /** A URL an <img> can load for a theme image. */
  themeImageUrl(id: string): string;
}

interface Session {
  readonly signedOut: boolean;
  onSignedOut(cb: () => void): () => void;
  /** true when requests can go out; refreshes first if due. */
  ensureFresh(): Promise<boolean>;
  signIn(): void;
  signOut(): Promise<void>;
}

/** Small per-install settings: theme, client_id. Not secrets. */
interface Prefs {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

interface Host {
  transport: Transport;
  session: Session;
  openSocket(): SocketLike;          // the engine's existing type
  prefs: Prefs;
  storage(serverId: string): Promise<SyncStorage>;   // see "Storage"
}
```

`api` keeps returning a `Response`, so the call sites in `loader.ts`, `editing.ts` and
`remote.ts` don't change. The desktop implementation builds a `Response` from the
command's status, headers and body.

The two hosts differ behind the interfaces in these ways:

- **Refresh.** The web transport retries after `401 session_refresh_needed`, because
  the BFF never refreshes on its own. On the desktop, Rust refreshes itself, so the
  transport never sees `session_refresh_needed`. It sees `signed_out` only when the
  server refuses the refresh token (`invalid_grant`), or the Access session has ended.
- **Idle timeout and cross-tab state.** `watchSession`, the Web Lock and the
  `potem-session` BroadcastChannel stay in the web host. The desktop has one window, one
  session and no idle sign-out (see "Where the web app's behaviour differs").
- **Attachments.** On the web, `openAttachment` checks the session and clicks an
  `<a download>`, as `download.ts` does now. On the desktop, the command shows the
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

The desktop app signs in as the Mac app does (potem-apple `docs/HANDOFF.md`, "Sign-in";
`SyncKit/Auth/LoopbackReceiver.swift`). All of it runs in Rust.

1. The person types the server's URL. It is never built in. Rust accepts `https`
   origins only, plus `http` on a loopback host for development builds.
2. Rust calls `GET /api/v1/sync/info` without a token and reads `server_id`. A redirect
   to a `cloudflareaccess.com` login instead of JSON means Access is in front (SYNC-API
   section 8.1); Rust then uses the Access sign-in path in step 5.
3. Rust starts a listener on `127.0.0.1` on a free port, serving one path, `/cb`.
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
   `cf_access_expires_at` when present) in Credential Manager, keeps the access token in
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

**Credential Manager layout.** One generic credential per secret, keyed by account:
`potem/<server_id>/refresh`, `potem/<server_id>/access-cf`. Microsoft limits a
credential's secret to 2,560 bytes (`CRED_MAX_CREDENTIAL_BLOB_SIZE`,
[CREDENTIAL structure](https://learn.microsoft.com/windows/win32/api/wincred/ns-wincred-credentialw)),
so each token gets its own entry rather than one JSON blob; an Access JWT alone can be
over a kilobyte. The `keyring` crate is at 4.x and now sits on `keyring-core` with
per-platform store crates (`windows-native-keyring-store` for Credential Manager;
[keyring on docs.rs](https://docs.rs/keyring/latest/keyring/)); the shell can use
`keyring-core` with that store directly. The non-secret account record (origin,
`server_id`, `client_id`, display email) goes in an accounts file in the app's data
folder.

**Sign-out** revokes the refresh token at `/token` with `token_type_hint` (the web BFF's
`revoke` in `src/bff/auth.ts` does the same as a confidential client; the desktop sends
its public `client_id`), deletes the account's credentials, and deletes the account's
database (SYNC-API section 14.2: removing an account deletes its file). If edits are
unsent, it first says how many will be lost and gives the outbox up to 3 seconds to send
them, as the web client's Sign out button does.

## Storage

The web mirror and outbox live in memory, so closing the window loses unsent edits. The
offline requirement needs both on disk. The storage interface lives in `src/sync` and
uses host-free types only; the desktop implements it with SQLite through Rust commands,
and the web keeps an in-memory implementation behind the same interface for now.
Whether the web moves to IndexedDB is web milestone 5's decision. (The BFF already
returns a per-session `data_key`, unused so far, for encrypting such a web store.)

```ts
// workers/web/src/sync/storage.ts (sketch)

interface StoredMutation {
  mutation: Mutation;            // id and at as first enqueued
  state: "unsent" | "applied";   // applied: answered, waiting for a pull to land
}

interface StoredAccount {
  kind: "server" | "local";
  cursor: string | null;
  /** false while a full sync is still paging. */
  complete: boolean;
  rows: readonly FeedChange[];   // one current row per entity, as the feed sends it
  outbox: readonly StoredMutation[];
}

/** One atomic write. */
interface Commit {
  reset?: true;                  // delete every row first (a full sync's first page)
  rows?: readonly FeedChange[];  // upserts and deletion records, applied in order
  cursor?: string;
  complete?: boolean;
  putMutations?: readonly StoredMutation[];
  dropMutations?: readonly string[];
}

interface SyncStorage {
  load(): Promise<StoredAccount>;
  commit(c: Commit): Promise<void>;
  /** A 410: discard local data before the full sync. Keeps unsent mutations. */
  wipe(): Promise<void>;
  meta(key: string): Promise<string | null>;
  setMeta(key: string, value: string): Promise<void>;
  close(): Promise<void>;
}
```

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
  pull interrupted during a full sync resumes from the stored cursor with `complete`
  false, and the app shows the sync as still loading rather than presenting a partial
  list as the whole.
- **A 410 discards local data and runs a full sync.** Unsent mutations survive it, as
  they do in memory today ("pending edits survive a 410 resync").
- **One database per account,** named after `server_id` from `GET /sync/info` (SYNC-API
  section 14.2). `server_id` is a UUID today (`IndexCore.syncInfo`); Rust still checks
  the name against `[A-Za-z0-9-]{1,64}` before using it in a path.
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

The engine changes this needs are small. `pullAll` gains a storage argument and commits
before `applyPage`. `createOutbox` gains a persistence hook and an initial queue, and
`send` waits for the enqueue's commit. Both keep working with the in-memory
implementation, so the web's behaviour doesn't change.

The desktop schema stays generic so that task logic stays in TypeScript, in one engine:
an `entities` table of `(kind, id, data_json)`, an `outbox` table of
`(seq, id, state, mutation_json)`, and a `meta` table. Rust doesn't interpret task
fields, and search stays the engine's local search over the in-memory mirror (SYNC-API
section 4.10), so the database needs no full-text index. Each command runs one SQLite
transaction. The files live in the app's per-user local data folder (under
`%LOCALAPPDATA%`), which only that Windows user can read.

**Rust commands or the SQL plugin.** `tauri-plugin-sql` would let the page run SQL
directly. The shell uses its own `rusqlite` commands instead: the page can then only
make the writes the interface names, the file path comes from `server_id` in Rust
rather than from the page, and the commit rules (page plus cursor, clear plus first
page) are enforced in one place.

**Local accounts.** A local-only account (phase 4) is a `StoredAccount` with
`kind: "local"`, the reserved `server_id` `local` as the Mac app uses, no cursor, and
`complete` true. Its engine commits each edit's resulting rows and drops the mutation in
one `Commit`, which the interface already allows.

## Windows behaviour

The app keeps Potem's look and adopts Windows conventions for how it behaves.

**Title bar: use the native one.** Keep Tauri's window decorations on and set the
window theme to follow Potem's light or dark setting, so the frame matches. A
custom-drawn title bar (`decorations: false` plus `data-tauri-drag-region`;
[window customization](https://v2.tauri.app/learn/window-customization/)) would look
more like the Mac app, but the app would then have to rebuild what Windows gives the
native frame: Snap Layouts on the maximize button, the Alt+Space window menu, resize
edges, and the caption buttons' accessibility. Tauri's documentation says nothing about
Windows Snap Layouts with a custom title bar, and I couldn't confirm that it works. The
Potem look lives in the content area, which is nearly the whole window. If the owner
prefers a custom bar, it is a contained change in phase 3.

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
  clears memory only.
- **Idle timeout.** The web signs out after `idle_minutes` without activity, because a
  browser may be shared. The desktop has no idle sign-out: the Windows lock screen
  covers an unattended machine, and the refresh token's 14-day slide bounds a forgotten
  one.
- **Leave-page warning.** The web asks before unloading while edits are unsent
  (`beforeunload` in `main.tsx`). In phase 1 the desktop does the same on the window's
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

Delivers the seams, with no change in web behaviour.

Changes in `workers/web`:

- `src/app/host.ts` with `Transport`, `Session`, `Prefs` and `Host`. `api.ts`,
  `session.ts` and `download.ts` become the web host's implementation; `main.tsx`
  builds the web `Host` and passes it to the app.
- `App.tsx`'s socket and sign-in link, and `model.ts`'s `attachmentHref`, go through
  the `Host`.
- `src/sync/storage.ts` with the interface and an in-memory implementation; `pullAll`
  and `createOutbox` take it.
- `watchLive` takes the hidden-close delay as an option.
- The boundary test for `src/hosts/tauri` (it can land with an empty folder).

Done when every existing web test passes unchanged in meaning, the engine's boundary
test still passes, and the web client deployed to the test server behaves as before.

### Phase 1: the trial

Delivers a Tauri window on one of the owner's Windows machines, signed in directly to
the test server, with live sync and edits. It is built and run on that machine
(`tauri dev` against the Vite dev server, then `tauri build`).

Changes:

- `apps/desktop/`: the shell with sign-in, Credential Manager, the transport and
  socket commands, the path allowlist and the host pin.
- `src/hosts/tauri/`: the desktop `Host`, with in-memory storage.
- A second Vite entry for `dist-desktop`.

Done when the person can sign in with a typed server URL, the window shows the account's
lists and tasks, edits made in the window reach the server, edits made on another device
appear within seconds through the socket, signing out revokes the grant, and no token
appears in the webview's storage, the page's memory, or any log. Tests create only tasks
with a recognizable prefix, on the test server, never production.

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

Delivers reminders, the tray, Open at Login, a global quick-add shortcut, an installer,
code signing and automatic updates.

- **Reminders.** `tauri-plugin-notification` shows a toast at once, but its desktop
  code ignores scheduling ("the scheduling and grouping options are ignored", in the
  plugin's
  [desktop source](https://docs.rs/crate/tauri-plugin-notification/latest/source/src/desktop.rs)),
  and its documentation says that on Windows it "only works for installed apps"
  ([notification plugin](https://v2.tauri.app/plugin/notification/)). So reminders need
  a running process: the page computes the next 48 hours of reminders whenever the
  mirror changes and hands Rust the list; Rust keeps the timers and shows each toast;
  at start, it shows reminders missed in the last few hours once. With the tray and Open
  at Login, the process is normally running. Reminders that fire with the app quit need
  Windows' own scheduled toasts (`ToastNotifier.AddToSchedule`). Microsoft's
  documentation disagrees with itself about whether an unpackaged desktop app may use
  them: the
  [`CreateToastNotifier` remarks](https://learn.microsoft.com/uwp/api/windows.ui.notifications.toastnotificationmanager.createtoastnotifier)
  say "Desktop apps cannot schedule a toast", while
  [Schedule an app notification](https://learn.microsoft.com/windows/apps/develop/notifications/app-notifications/app-notifications-scheduled)
  describes scheduling that works whether the app is running or not. Test this first in
  phase 3 on an installed, unpackaged build. If it needs package identity, the choice is
  MSIX packaging or reminders only while running. Either way an unpackaged toast needs
  a Start menu shortcut carrying the app's AppUserModelID; the plugin uses the Tauri
  `identifier` as that ID outside `target\debug` and `target\release`, and I haven't
  confirmed that Tauri's installer writes the shortcut with it. Also check whether
  Outlook raises its own reminders for the same To Do tasks, which would double them.
  Clicking a toast should open the task; I couldn't confirm that the plugin reports a
  toast click on Windows.
- **Tray and close-to-tray.** Tauri's tray icon support, with a menu: Open, Quick add,
  Quit. Closing the window hides it; Quit exits.
- **Open at Login.** `tauri-plugin-autostart`, off by default, switched in settings.
- **Global quick-add.** `tauri-plugin-global-shortcut` opens a small always-on-top
  window. It sends the new task to the main window's engine over a Tauri event rather
  than running a second engine, so there is one outbox per account.
- **Installer.** NSIS, per-user, so it installs without administrator rights and the
  updater can replace it the same way. Windows 11 includes WebView2; Tauri's installer
  can fetch it on older systems.
- **Signing.** Azure Artifact Signing (formerly Trusted Signing) through
  `bundle > windows > signCommand` with `artifact-signing-cli`
  ([Windows code signing](https://v2.tauri.app/distribute/sign/windows/)), run in CI on
  a Windows runner with the Azure credentials as secrets. Check the service's identity
  eligibility rules before relying on it.
- **Updates.** `tauri-plugin-updater`. Its signature check can't be turned off; the
  update signing key is separate from the code signing certificate and must be kept
  safe, because losing it means existing installs can't update. A static JSON on GitHub
  Releases is enough; `installMode: "passive"`
  ([updater plugin](https://v2.tauri.app/plugin/updater/)).

Done when a signed installer from a release installs without a SmartScreen warning,
reminders fire as tested, the app updates itself from the next release, and Open at Login
and the quick-add shortcut work after a reboot.

### Phase 4: local mode, if wanted

Delivers accounts kept only on the device. It is a TypeScript port of SyncKit's
`LocalEngine` and `NextOccurrence`, in `src/sync`, so the web client could offer it
too:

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

## Server changes

Only one, and only for servers behind Cloudflare Access: loopback redirect URIs in
`ACCESS_HANDOFF_REDIRECT_URIS` match on any port (see "Sign-in"). Everything else uses
the sync API as it is.

## Open questions for the owner

1. **Local mode:** build phase 4, or not?
2. **Title bar:** the native Windows title bar, themed to Potem's light or dark
   (recommended), or a custom-drawn one like the Mac app's?
3. **Reminders with the app quit:** if scheduled toasts need package identity, ship as
   MSIX, or accept reminders only while the app runs (it sits in the tray and opens at
   login)?
4. **Encrypting the local database:** rely on the Windows profile's file permissions
   and BitLocker, or encrypt the SQLite file (SQLCipher) with a key in Credential
   Manager? Encryption guards a copied file; it doesn't guard against malware running as
   the same user, which can read the key too.
