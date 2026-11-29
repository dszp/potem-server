// The web host: the BFF's /bff/api proxy, the cookie session, localStorage and
// the page's WebSocket, assembled from the pieces the app used to wire up in
// main.tsx and App.tsx.

import { memoryStorage } from "../sync/storage.ts";
import type { MirrorStore } from "../sync/store.ts";
import { UPLOAD_TIMEOUT_MS, createBffFetch, sendUpload, withTimeout, type BffFetch } from "./api.ts";
import { openAttachment, saveWithAnchor } from "./download.ts";
import type { Host, Prefs } from "./host.ts";
import { attachmentHref } from "./model.ts";
import { type SessionClient, createSessionClient, watchSession } from "./session.ts";

export interface WebHostEnv {
  win: Window & typeof globalThis;
  store: MirrorStore;
}

/** A hidden page closes its push socket after this long. */
const HIDDEN_SOCKET_CLOSE_MS = 5 * 60_000;

/**
 * The host, with the raw session client and BFF fetch it is built on. App.tsx
 * still takes those two until it reads everything through the host.
 */
export function createWebHostParts(env: WebHostEnv): { host: Host; client: SessionClient; bff: BffFetch } {
  const { win } = env;
  // Every request gives up after 30 s (withTimeout), so a hung one can't hold
  // the cross-tab refresh lock.
  const fetchFn = withTimeout((input, init) => win.fetch(input, init));
  const client = createSessionClient(fetchFn, { store: env.store });
  const bff = createBffFetch(fetchFn, client);
  // Uploads get their own BffFetch with a longer timeout: 30 s is too short to
  // send 25 MiB on a slow link.
  const uploadBff = createBffFetch(
    withTimeout((input, init) => win.fetch(input, init), UPLOAD_TIMEOUT_MS),
    client,
  );
  // Reading localStorage throws when the browser blocks site data; the app
  // then uses a client_id for this page only.
  let prefs: Prefs | null = null;
  try {
    prefs = win.localStorage;
  } catch {
    /* no storage */
  }
  const save = saveWithAnchor(win.document);
  const attachmentUrl = attachmentHref;

  const host: Host = {
    transport: {
      api: bff,
      uploadAttachment: (req) => sendUpload(uploadBff, req),
      attachmentUrl,
      saveAttachment: (id, name) => openAttachment(client, attachmentUrl(id), name, save),
      async previewAttachment(id) {
        // A check that can't reach the BFF still lets the <img> try, as a
        // download does (openAttachment).
        let ok = true;
        try {
          ok = await client.ensureFresh();
        } catch (e) {
          console.warn("session check before preview failed", e);
        }
        return ok ? attachmentUrl(id) : null;
      },
      themeImageUrl: (id) => `/bff/api/theme-images/${encodeURIComponent(id)}`,
    },
    session: {
      get signedOut() {
        return client.signedOut;
      },
      onSignedOut: (cb) => client.onSignedOut(cb),
      ensureFresh: () => client.ensureFresh(),
      watch: () => watchSession(client, { target: win, doc: win.document, win }),
      signIn: (returnTo) => win.location.assign(`/auth/login?${new URLSearchParams({ return_to: returnTo })}`),
      signOut: () => client.logout(),
    },
    openSocket: () => new win.WebSocket(new URL("/bff/socket", win.location.href).href.replace(/^http/, "ws")),
    hiddenSocketCloseMs: HIDDEN_SOCKET_CLOSE_MS,
    prefs,
    // One mirror lives in memory only: a reload pulls again.
    storage: memoryStorage(),
  };
  return { host, client, bff };
}

export function createWebHost(env: WebHostEnv): Host {
  return createWebHostParts(env).host;
}
