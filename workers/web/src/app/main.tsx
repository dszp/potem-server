import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { memoryStorage } from "../sync/storage.ts";
import { MirrorStore } from "../sync/store.ts";
import { createActiveTab, stepAside } from "./active-tab.ts";
import { App, AppContext, type AppDeps, LoadingPage } from "./App.tsx";
import { blockStrayFileDrops } from "./drag.ts";
import { dirtyEditors } from "./edit-session.ts";
import { createEditing, flushWithin, mayReloadSilently, warnOnLeave, watchOnline } from "./editing.ts";
import { createLoader } from "./loader.ts";
import { createConnectivity } from "./offline.ts";
import {
  beginStart,
  createStorageGate,
  leaveOldServer,
  readSavedStart,
  rememberDroppedUploads,
  takeDroppedEditsText,
  takeDroppedUploadsText,
} from "./start.ts";
import { getTheme, setTheme } from "./theme.ts";
import { NO_UPDATES, createUpdates } from "./sw-register.ts";
import { createWebHost } from "./web-host.ts";
import { noteFormat } from "./note-format.ts";
import { ErrorBoundary } from "./views/ErrorBoundary.tsx";
import { NoteFormatContext } from "./views/MarkdownNote.tsx";
import { OpenElsewhere } from "./views/OpenElsewhere.tsx";
import { SignedOutPage } from "./views/SignIn.tsx";

// One tab at a time is the active one (active-tab.ts). This tab claims it
// before anything else: a tab that loses opens no database, creates no host
// and only shows "Potem is open in another tab." with Use here.
//
// The active tab has one mirror, host, storage, loader and outbox. Storage
// opens before the loader and the outbox exist, so nothing writes before its
// key is set. The saved rows fill the mirror and the saved edits the outbox
// before the first render; the network comes after (start.ts).
const root = createRoot(document.getElementById("root")!);
const activeTab = createActiveTab({
  // Missing on an insecure origin and in older browsers: every tab is then active, as before.
  locks: window.navigator.locks ?? null,
  channel: typeof BroadcastChannel === "function" ? new BroadcastChannel("potem-session") : null,
});
// Set before a reload the page starts itself, so the leave-page warning doesn't block it.
let leavingOnPurpose = false;
const reload = () => {
  leavingOnPurpose = true;
  window.location.reload();
};

function showElsewhere(): void {
  root.render(
    <OpenElsewhere
      onUseHere={async () => {
        await activeTab.takeOver();
        // Released before the reload, so the new page's claim finds the lock free
        // whenever the browser drops this document's locks.
        activeTab.release();
        reload();
      }}
    />,
  );
}

async function start(): Promise<void> {
  if (!(await activeTab.claim())) {
    showElsewhere();
    return;
  }
  // Shown while storage opens: without a stored key that waits on the network,
  // and so does a saved session whose deadlines passed (readSavedStart).
  root.render(<LoadingPage />);
  const store = new MirrorStore();
  const host = createWebHost({ win: window, store });
  // A sign-out the server hasn't heard goes first; until it has, nothing reads the session or opens storage.
  const begun = await beginStart(host);
  if ("signedOut" in begun) {
    root.render(<SignedOutPage session={host.session} returnTo={window.location.pathname + window.location.search} />);
    return;
  }
  const { opened } = begun;
  const syncStorage = opened?.storage ?? memoryStorage();
  // An offline open past the saved session deadlines hydrates no rows, and is
  // lapsed unless the session answers (readSavedStart).
  const { saved, outbox: savedOutbox, lapsed } = await readSavedStart(opened, Date.now());
  const connectivity = createConnectivity({ win: window });
  const loader = createLoader(host.transport.api, store, host.session, syncStorage, saved, (r) => connectivity.reportPull(r));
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
    initial: savedOutbox,
    ready: () => gate.ready(),
  });
  const leaveState = () => ({
    editorDirty: dirtyEditors.any(),
    unsentUploads: editing.uploads.unsent(),
    unsentEdits: editing.outbox.unsent().length,
    unsavedEdits: editing.unsaved(),
    storageKeepsEdits: opened !== null,
    leavingOnPurpose,
  });
  window.addEventListener("beforeunload", (e) => {
    if (!warnOnLeave(leaveState())) return;
    e.preventDefault();
    e.returnValue = "";
  });
  // After editing listens, so its count of kept edits is set: the lapsed screen
  // says how many wait. A session the recheck found signed out has ended
  // already, and editing handled that when it was created.
  if (lapsed) host.session.expire();
  watchOnline(editing.outbox, window);
  blockStrayFileDrops(window);
  // The browser's own theme store; a desktop host supplies its own Appearance.
  const appearance = {
    get: () => getTheme({ storage: host.prefs }),
    set: (theme: Parameters<typeof setTheme>[0]) => setTheme(theme, { storage: host.prefs, root: document.documentElement }),
  };
  // Edits a server switch discarded, and uploads a takeover by this tab dropped in the other one, each said once.
  const dropped = [takeDroppedEditsText(host.prefs), takeDroppedUploadsText(host.prefs)].filter((t) => t !== null).join(" ");
  // The reload that puts a new version live skips the leave prompt only when
  // nothing would be lost (an open edit box, an upload, an edit not yet written
  // to storage); otherwise the browser asks, and a cancel keeps this page.
  // The dev server registers no worker.
  const updates = import.meta.env.DEV
    ? NO_UPDATES
    : createUpdates(window.navigator, () => {
        if (mayReloadSilently(leaveState())) leavingOnPurpose = true;
        window.location.reload();
      });
  const deps: AppDeps = {
    host,
    store,
    loader,
    editing,
    appearance,
    gate,
    connectivity,
    droppedText: dropped || null,
    updates,
    storageKeepsEdits: opened !== null,
  };

  // Another tab's Use here: unsent edits get up to 3 s to go, as at sign-out;
  // what is still unsent stays stored, for that tab's outbox to start from.
  activeTab.onStepAside(() => {
    void stepAside({
      flush: () => flushWithin(editing.outbox),
      stop() {
        leavingOnPurpose = true;
        // Stops sending without touching storage (the stored edits are the next tab's) and
        // stops listening for a sign-out. Uploads aren't stored: the next tab says how many were lost.
        rememberDroppedUploads(host.prefs, editing.handOver());
        // Unmounting the app stops live sync (socket and poll), the focus pull and the session watch.
        flushSync(() => root.render(null));
        // This tab holds no data from here on.
        store.clear();
        store.seal();
      },
      // The halted outbox's writes land first, so every unsent edit is on disk for the next tab.
      close: () => editing.outbox.stored().then(() => opened?.close()),
      release: () => activeTab.release(),
      show: showElsewhere,
    });
  });

  // Formatted or plain notes, remembered in this browser's prefs.
  const formatting = noteFormat(host.prefs);
  root.render(
    <ErrorBoundary onSignOut={() => host.session.signOut()} onReload={() => window.location.reload()}>
      <AppContext.Provider value={deps}>
        <NoteFormatContext.Provider value={formatting}>
          <App />
        </NoteFormatContext.Provider>
      </AppContext.Provider>
    </ErrorBoundary>,
  );
}

void start();
