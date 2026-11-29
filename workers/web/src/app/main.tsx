import { createRoot } from "react-dom/client";
import "./styles.css";
import { memoryStorage } from "../sync/storage.ts";
import { MirrorStore } from "../sync/store.ts";
import { App, AppContext, type AppDeps } from "./App.tsx";
import { blockStrayFileDrops } from "./drag.ts";
import { dirtyEditors } from "./edit-session.ts";
import { createEditing, watchOnline } from "./editing.ts";
import type { OpenedStorage } from "./host.ts";
import { createLoader } from "./loader.ts";
import { createStorageGate } from "./start.ts";
import { getTheme, setTheme } from "./theme.ts";
import { createWebHost } from "./web-host.ts";
import { ErrorBoundary } from "./views/ErrorBoundary.tsx";

// One mirror, host, storage, loader and outbox per page. Storage opens before
// the loader and the outbox exist, so nothing writes before its key is set.
// The saved rows fill the mirror and the saved edits the outbox before the
// first render; the network comes after (start.ts).
const store = new MirrorStore();
const host = createWebHost({ win: window, store });

async function openSaved(): Promise<OpenedStorage | null> {
  try {
    return await host.openStorage();
  } catch (e) {
    // Nothing to open (signed out, or offline with no saved key): the app
    // shows its sign-in or load-failure screen, as it does without storage.
    console.warn("could not open local storage", e);
    return null;
  }
}

async function start(): Promise<void> {
  const opened = await openSaved();
  const syncStorage = opened?.storage ?? memoryStorage();
  const saved = opened?.saved;
  if (saved && saved.rows.length > 0) store.applyPage(saved.rows);
  const loader = createLoader(
    host.transport.api,
    store,
    host.session,
    syncStorage,
    saved && { cursor: saved.cursor, complete: saved.complete },
  );
  // The gate's handlers run only once keyCheck has settled, a microtask after
  // this synchronous run at the earliest, so `editing` is set by then.
  const gate = createStorageGate({
    opened,
    online: window,
    onRekeyed: () => loader.discardSaved(),
    onServerChanged() {
      // The saved rows and edits were the other server's: drop them from
      // memory before ending the refusal of writes, then start over on the new
      // server's database, which may hold rows of its own from an earlier visit.
      editing.outbox.halt();
      editing.uploads.drop();
      store.clear();
      opened?.acknowledgeWrongServer();
      window.location.reload();
    },
  });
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
    initial: saved?.outbox,
    ready: () => gate.ready(),
  });
  // Closing or reloading the tab asks first while an edit box holds a change
  // it hasn't saved (unloading doesn't unmount the boxes, so they can't
  // save) or an upload waits (uploads live in memory only). Unsent edits are
  // in storage and send on the next start, unless the page has no storage.
  window.addEventListener("beforeunload", (e) => {
    const unsavedEdits = opened === null && editing.outbox.unsent().length > 0;
    if (!dirtyEditors.any() && editing.uploads.unsent() === 0 && !unsavedEdits) return;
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
  const deps: AppDeps = { host, store, loader, editing, appearance, gate };

  createRoot(document.getElementById("root")!).render(
    <ErrorBoundary onSignOut={() => host.session.signOut()} onReload={() => window.location.reload()}>
      <AppContext.Provider value={deps}>
        <App />
      </AppContext.Provider>
    </ErrorBoundary>,
  );
}

void start();
