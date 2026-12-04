// The web host: the BFF's /bff/api proxy, the cookie session, localStorage,
// IndexedDB, WebCrypto and the page's WebSocket. With the other web host files
// (host-boundary.test.ts) it is the only code that knows the BFF and those APIs.

import { sealSecret } from "./adapter-seal.ts";
import type { MirrorStore } from "../sync/store.ts";
import { UPLOAD_TIMEOUT_MS, createBffFetch, sendUpload, withTimeout } from "./api.ts";
import { openAttachment, saveMadeFile, saveWithAnchor } from "./download.ts";
import type { Host, OpenedStorage, Prefs } from "./host.ts";
import { serverIdOf } from "./loader.ts";
import { DEADLINES_META, type Deadlines, parseDeadlines } from "./offline.ts";
import { type OpenedAccount, SERVER_ID_PREF, openWebStorage } from "./open-storage.ts";
import { isServerId } from "./server-id.ts";
import { createSessionClient, logoutOutcome, watchSession } from "./session.ts";

export interface WebHostEnv {
  win: Window & typeof globalThis;
  store: MirrorStore;
}

/** The prefs key set while a sign-out the server hasn't heard is pending. */
export const PENDING_LOGOUT_PREF = "potem.pending_logout";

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
  // Uploads, and the export's picture reads, get their own BffFetch with a
  // longer timeout: 30 s is too short to move 25 MiB on a slow link.
  const longBff = createBffFetch(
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

  // A sign-out the server hasn't heard (it got no answer): the sealed session
  // cookie is still in the browser, and a reload once online would be signed
  // in again. The pref keeps it across page loads (memory only when prefs are
  // blocked); every start sends it first (start.ts beginStart), and so does
  // the next online event.
  let pendingInMemory = false;
  const pendingListeners = new Set<() => void>();
  const signOutPending = (): boolean => {
    try {
      if (prefs) return prefs.getItem(PENDING_LOGOUT_PREF) === "1";
    } catch {
      /* unreadable: this page's own memory */
    }
    return pendingInMemory;
  };
  const setPending = (on: boolean) => {
    pendingInMemory = on;
    try {
      if (on) prefs?.setItem(PENDING_LOGOUT_PREF, "1");
      else prefs?.removeItem(PENDING_LOGOUT_PREF);
    } catch (e) {
      console.warn("could not remember the pending sign-out", e);
    }
    for (const fn of [...pendingListeners]) fn();
  };
  /**
   * POST /auth/logout: true only when the BFF confirms the session has ended.
   * handleLogout (src/bff/auth.ts) answers 204 with the cookie cleared; a 401
   * {"error":"signed_out"} also means no session is left. Anything else counts
   * as no answer and keeps the sign-out pending: a failed request, a 5xx, a
   * 403 (CSRF), and a redirect or page that isn't the BFF's (Cloudflare
   * Access in front of it), which `redirect: "manual"` keeps from being
   * followed to a 200.
   */
  const postLogout = async (): Promise<boolean> => {
    let res: Response;
    try {
      res = await fetchFn("/auth/logout", { method: "POST", headers: { "x-potem": "1" }, redirect: "manual" });
    } catch (e) {
      console.warn("sign-out request got no answer", e);
      return false;
    }
    if ((await logoutOutcome(res)) === "confirmed") return true;
    console.warn(`sign-out request not confirmed: ${res.type === "opaqueredirect" ? "redirect" : res.status}`);
    return false;
  };
  let finishing: Promise<boolean> | null = null;
  const finishSignOut = (): Promise<boolean> => {
    if (!signOutPending()) return Promise.resolve(true);
    finishing ??= postLogout()
      .then((heard) => {
        if (heard) setPending(false);
        return heard;
      })
      .finally(() => {
        finishing = null;
      });
    return finishing;
  };
  win.addEventListener("online", () => {
    if (signOutPending()) void finishSignOut();
  });

  const discardSaved = async (): Promise<void> => {
    if (!client.signedOut) throw new Error("discardSaved: the session hasn't ended");
    // Pending until the server confirms, and the data goes at once: a slow
    // logout request mustn't leave it on disk, nor a tab closed meanwhile
    // forget that the server's session may still be open.
    setPending(true);
    const [confirmed] = await Promise.all([postLogout(), destroyLocal()]);
    if (confirmed) setPending(false);
  };

  // A sign-out in flight; close() waits for it, so a takeover can't keep a database the sign-out must delete.
  let loggingOut: Promise<void> | null = null;
  const signOut = (): Promise<void> => {
    // After an expiry the session has already ended, so logout() would do
    // nothing: Sign out then means discarding what the expiry kept.
    if (client.signedOut) return discardSaved();
    // Pending from the start: a tab closed while the request is out must not
    // leave a live cookie that the next start trusts. A confirmed answer
    // clears it, and so does a refusal, which leaves the page signed in.
    setPending(true);
    const p = client.logout().then(
      () => {
        if (!client.signedOutLocally) setPending(false);
      },
      (e: unknown) => {
        setPending(false);
        throw e;
      },
    );
    loggingOut = p.catch(() => undefined);
    return p;
  };

  // What an explicit sign-out deletes: the opened database, then every other
  // potem-<server id> database this browser holds (one left by an earlier
  // server, or by a delete that was blocked), and the remembered server id.
  // Nothing once the database was handed to another tab: it is that tab's.
  let account: OpenedAccount | null = null;
  let handedOver = false;
  let destroying: Promise<void> | null = null;
  const destroyLocal = (): Promise<void> =>
    (destroying ??= (async () => {
      if (handedOver) return;
      await account?.destroy().catch((e: unknown) => console.warn("could not delete the local database", e));
      let idb: IDBFactory | undefined;
      try {
        idb = win.indexedDB;
      } catch {
        /* no IndexedDB: nothing saved */
      }
      if (idb && typeof idb.databases === "function") {
        const all = await idb.databases().catch(() => []);
        await Promise.all(
          all
            .map((d) => d.name ?? "")
            .filter((name) => name.startsWith("potem-") && isServerId(name.slice("potem-".length)))
            .map(
              (name) =>
                new Promise<void>((resolve) => {
                  const r = idb.deleteDatabase(name);
                  r.onsuccess = r.onerror = r.onblocked = () => resolve();
                }),
            ),
        );
      }
      try {
        prefs?.removeItem(SERVER_ID_PREF);
      } catch {
        /* prefs unavailable */
      }
    })());
  // Run after every sign-out listener, editing's included: its erase is queued
  // first, and destroy's erase, close and delete follow it. An expiry keeps
  // everything, for the next sign-in to re-key, unless discardSaved() is asked.
  client.onSignedOut((reason) => {
    if (reason === "signed_out") queueMicrotask(() => void destroyLocal());
  });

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
    account = opened.account;
    // A sign-out that finished while the database opened ran destroyLocal()
    // without it: delete it now, after that run.
    if (client.signOutReason === "signed_out") {
      destroying = (destroying ?? Promise.resolve())
        .then(() => opened.account.destroy())
        .catch((e: unknown) => console.warn("could not delete the local database", e));
    }
    return {
      ...opened,
      async close() {
        await loggingOut;
        // A sign-out deletes the database, which also closes it.
        if (destroying) return destroying;
        handedOver = true;
        return opened.close();
      },
    };
  }

  return {
    transport: {
      api: bff,
      uploadAttachment: (req) => sendUpload(longBff, req),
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
      readThemeImage: (id) => longBff(`theme-images/${encodeURIComponent(id)}`),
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
      discardSaved,
      get signOutPending() {
        return signOutPending();
      },
      onSignOutPending(cb) {
        pendingListeners.add(cb);
        return () => void pendingListeners.delete(cb);
      },
      finishSignOut,
    },
    openSocket: () => new win.WebSocket(new URL("/bff/socket", win.location.href).href.replace(/^http/, "ws")),
    hiddenSocketCloseMs: HIDDEN_SOCKET_CLOSE_MS,
    prefs,
    saveFile: (name, parts, type) => saveMadeFile(save, win.URL, (fn, ms) => win.setTimeout(fn, ms))(name, parts, type),
    sealSecret,
    openStorage: () => (opening ??= openStorage()),
  };
}
