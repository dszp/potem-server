import { createRoot } from "react-dom/client";
import "./styles.css";
import { memoryStorage } from "../sync/storage.ts";
import { MirrorStore } from "../sync/store.ts";
import { App, AppContext, type AppDeps } from "./App.tsx";
import { blockStrayFileDrops } from "./drag.ts";
import { dirtyEditors } from "./edit-session.ts";
import { createEditing, warnOnLeave, watchOnline } from "./editing.ts";
import type { OpenedStorage } from "./host.ts";
import { INFO_META, createLoader } from "./loader.ts";
import { createStorageGate, leaveOldServer, takeDroppedEditsText } from "./start.ts";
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
  // The last /sync/info, so an offline page has the owner's zone and the capabilities.
  const savedInfo = opened ? await opened.storage.meta(INFO_META).catch(() => null) : null;
  const loader = createLoader(
    host.transport.api,
    store,
    host.session,
    syncStorage,
    saved && { cursor: saved.cursor, complete: saved.complete, rows: saved.rows, info: savedInfo },
  );
  // Set before a reload the page starts itself, so the leave-page warning doesn't block it.
  let leavingOnPurpose = false;
  // The gate's handlers run only once keyCheck has settled, a microtask after
  // this synchronous run at the earliest, so `editing` is set by then.
  const gate = createStorageGate({
    opened,
    online: window,
    onRekeyed: () => loader.discardSaved(),
    onServerChanged(unsent) {
      // The reload starts over on the new server's database, which may hold
      // rows of its own from an earlier visit.
      if (!opened) return;
      const reload = () => {
        leavingOnPurpose = true;
        window.location.reload();
      };
      leaveOldServer({ outbox: editing.outbox, uploads: editing.uploads, store, opened, prefs: host.prefs, reload }, unsent);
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
  window.addEventListener("beforeunload", (e) => {
    const leave = {
      editorDirty: dirtyEditors.any(),
      unsentUploads: editing.uploads.unsent(),
      unsentEdits: editing.outbox.unsent().length,
      unsavedEdits: editing.unsaved(),
      storageKeepsEdits: opened !== null,
      leavingOnPurpose,
    };
    if (!warnOnLeave(leave)) return;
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
  const deps: AppDeps = { host, store, loader, editing, appearance, gate, droppedEdits: takeDroppedEditsText(host.prefs) };

  createRoot(document.getElementById("root")!).render(
    <ErrorBoundary onSignOut={() => host.session.signOut()} onReload={() => window.location.reload()}>
      <AppContext.Provider value={deps}>
        <App />
      </AppContext.Provider>
    </ErrorBoundary>,
  );
}

void start();
