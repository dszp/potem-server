import { createRoot } from "react-dom/client";
import "./styles.css";
import { type SyncStorage, memoryStorage } from "../sync/storage.ts";
import { MirrorStore } from "../sync/store.ts";
import { App, AppContext, type AppDeps } from "./App.tsx";
import { blockStrayFileDrops } from "./drag.ts";
import { dirtyEditors } from "./edit-session.ts";
import { createEditing, watchOnline } from "./editing.ts";
import { createLoader } from "./loader.ts";
import { getTheme, setTheme } from "./theme.ts";
import { createWebHost } from "./web-host.ts";
import { ErrorBoundary } from "./views/ErrorBoundary.tsx";

// One mirror, host, storage, loader and outbox per page. Storage opens before
// the loader and the outbox exist, so nothing writes before its key is set.
// The saved rows and edits aren't used yet: the page still pulls in full.
const store = new MirrorStore();
const host = createWebHost({ win: window, store });

async function openSyncStorage(): Promise<SyncStorage> {
  try {
    return (await host.openStorage()).storage;
  } catch (e) {
    // Nothing to open (signed out, or offline with no saved key): the app
    // shows its sign-in or load-failure screen, as it does without storage.
    console.warn("could not open local storage", e);
    return memoryStorage();
  }
}

async function start(): Promise<void> {
  const syncStorage = await openSyncStorage();
  const loader = createLoader(host.transport.api, store, host.session, syncStorage);
  // Created before the app renders: its sign-out listener must run before the
  // app's, so the signed-out screen can show how many edits were not sent.
  const editing = createEditing({
    api: host.transport.api,
    store,
    loader,
    session: host.session,
    prefs: host.prefs,
    syncStorage,
    upload: (req) => host.transport.uploadAttachment(req),
  });
  // Closing or reloading the tab while edits or uploads wait to be sent, or
  // while an edit box holds a change it hasn't saved, asks first: the outbox
  // and the uploader live in memory only, and unloading doesn't unmount the
  // boxes, so they can't save.
  window.addEventListener("beforeunload", (e) => {
    if (editing.unsent() === 0 && !dirtyEditors.any()) return;
    e.preventDefault();
    e.returnValue = "";
  });
  watchOnline(editing.outbox, window);
  blockStrayFileDrops(window);
  // The browser's own theme store; a desktop host supplies its own Appearance.
  const appearance = {
    get: () => getTheme({ storage: host.prefs }),
    set: (theme: Parameters<typeof setTheme>[0]) => setTheme(theme, { storage: host.prefs, root: document.documentElement }),
  };
  const deps: AppDeps = { host, store, loader, editing, appearance };

  createRoot(document.getElementById("root")!).render(
    <ErrorBoundary onSignOut={() => host.session.signOut()} onReload={() => window.location.reload()}>
      <AppContext.Provider value={deps}>
        <App />
      </AppContext.Provider>
    </ErrorBoundary>,
  );
}

void start();
