// The web host: the BFF's /bff/api proxy, the cookie session, localStorage,
// IndexedDB, WebCrypto and the page's WebSocket. With the other web host files
// (host-boundary.test.ts) it is the only code that knows the BFF and those APIs.

import type { MirrorStore } from "../sync/store.ts";
import { UPLOAD_TIMEOUT_MS, createBffFetch, sendUpload, withTimeout } from "./api.ts";
import { openAttachment, saveWithAnchor } from "./download.ts";
import type { Host, OpenedStorage, Prefs } from "./host.ts";
import { serverIdOf } from "./loader.ts";
import { DEADLINES_META, type Deadlines, parseDeadlines } from "./offline.ts";
import { openWebStorage } from "./open-storage.ts";
import { createSessionClient, watchSession } from "./session.ts";

export interface WebHostEnv {
  win: Window & typeof globalThis;
  store: MirrorStore;
}

/** A hidden page closes its push socket after this long. */
const HIDDEN_SOCKET_CLOSE_MS = 5 * 60_000;

/** Where the browser downloads an attachment (the BFF's read-only proxy). */
const attachmentUrl = (id: string) => `/bff/api/attachments/${encodeURIComponent(id)}`;

export function createWebHost(env: WebHostEnv): Host {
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
  // The open storage the session's deadlines are saved to (offline.ts); null until openStorage resolves.
  let deadlineStorage: OpenedStorage["storage"] | null = null;
  const saveDeadlines = (d: Deadlines) => {
    deadlineStorage?.setMeta(DEADLINES_META, JSON.stringify(d)).catch((e: unknown) => {
      if (!client.signedOut) console.warn("could not save the session deadlines", e);
    });
  };

  // A sign-out in flight; close() waits for it, so a takeover can't keep a database the sign-out must delete.
  let loggingOut: Promise<void> | null = null;
  const signOut = (): Promise<void> => {
    const p = client.logout();
    loggingOut = p.catch(() => undefined);
    return p;
  };

  // One database per page: a second call gets the first one's answer.
  let opening: Promise<OpenedStorage> | null = null;
  async function openStorage(): Promise<OpenedStorage> {
    // Either may be missing (a private window, an insecure origin) or throw on access.
    const idb = win.indexedDB;
    const subtle = win.crypto?.subtle;
    if (!idb || !subtle) throw new Error("storage: IndexedDB or WebCrypto is unavailable");
    const opened = await openWebStorage({
      idb,
      subtle,
      random: (n) => win.crypto.getRandomValues(new Uint8Array(n)),
      prefs,
      // Any network failure (offline, or an Access redirect fetch can't follow) rejects here: "no network".
      // A signed-out answer ends the session as "expired" here, before editing exists to count anything.
      session: { dataKey: async () => ((await client.current()).signed_in ? client.dataKey() : null) },
      async serverId() {
        const res = await bff("sync/info");
        if (!res.ok) throw new Error(`/sync/info answered ${res.status}`);
        return serverIdOf(await res.json());
      },
    });
    deadlineStorage = opened.storage;
    // An offline open has no BFF answer: the deadlines the last page saved stand in
    // for it, so this page enforces them and keeps them current. An online open's
    // answer has already set the limits, and the seed does nothing.
    if (opened.offline) {
      const saved = parseDeadlines(await opened.storage.meta(DEADLINES_META).catch(() => null));
      if (saved) client.seedLimits(saved);
    }
    // An explicit sign-out destroys the key and the database. Run after every
    // sign-out listener, editing's included (registered after this one): its
    // erase is queued first, and destroy's erase, close and delete follow it.
    // An expiry keeps both, for the next sign-in to re-key.
    // Set synchronously, so close() after a sign-out waits for the delete.
    let destroying: Promise<void> | null = null;
    client.onSignedOut((reason) => {
      if (reason !== "signed_out") return;
      destroying = new Promise<void>((resolve) => {
        queueMicrotask(() => {
          opened.account
            .destroy()
            .catch((e: unknown) => console.warn("could not delete the local database", e))
            .finally(resolve);
        });
      });
    });
    return {
      ...opened,
      async close() {
        await loggingOut;
        // A finished sign-out deletes the database, which also closes it.
        if (destroying) return destroying;
        return opened.close();
      },
    };
  }

  return {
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
      get signOutReason() {
        return client.signOutReason;
      },
      onSignedOut: (cb) => client.onSignedOut(cb),
      ensureFresh: () => client.ensureFresh(),
      watch: () => watchSession(client, { target: win, doc: win.document, win, saveDeadlines }),
      // A lapse guessed from this device's clock: the other tabs have their own.
      expire: () => client.markSignedOut("expired", { broadcast: false }),
      signIn: (returnTo) => win.location.assign(`/auth/login?${new URLSearchParams({ return_to: returnTo })}`),
      signOut,
    },
    openSocket: () => new win.WebSocket(new URL("/bff/socket", win.location.href).href.replace(/^http/, "ws")),
    hiddenSocketCloseMs: HIDDEN_SOCKET_CLOSE_MS,
    prefs,
    openStorage: () => (opening ??= openStorage()),
  };
}
