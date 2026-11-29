import { createRoot } from "react-dom/client";
import "./styles.css";
import { memoryStorage } from "../sync/storage.ts";
import { MirrorStore } from "../sync/store.ts";
import { App, AppContext, type AppDeps } from "./App.tsx";
import { UPLOAD_TIMEOUT_MS, createBffFetch, sendUpload, withTimeout } from "./api.ts";
import { blockStrayFileDrops } from "./drag.ts";
import { dirtyEditors } from "./edit-session.ts";
import { createEditing, watchOnline } from "./editing.ts";
import { createLoader } from "./loader.ts";
import { createSessionClient } from "./session.ts";
import { getTheme, setTheme } from "./theme.ts";
import { ErrorBoundary } from "./views/ErrorBoundary.tsx";

// One mirror, session, loader and outbox per page. The mirror lives only in memory: a
// reload pulls again, and the session's data_key is not used yet.
// Every request gives up after 30 s (withTimeout), so a hung one can't hold
// the cross-tab refresh lock.
const fetchFn: typeof fetch = withTimeout((input, init) => fetch(input, init));
const store = new MirrorStore();
const session = createSessionClient(fetchFn, { store });
const bff = createBffFetch(fetchFn, session);
const syncStorage = memoryStorage();
const loader = createLoader(bff, store, session, syncStorage);
// Reading localStorage throws when the browser blocks site data; edits then
// use a client_id for this page only.
let storage: Storage | null = null;
try {
  storage = window.localStorage;
} catch {
  /* no storage */
}
// Uploads get their own BffFetch with a longer timeout (UPLOAD_TIMEOUT_MS):
// 30 s is too short to send 25 MiB on a slow link.
const uploadBff = createBffFetch(withTimeout((input, init) => fetch(input, init), UPLOAD_TIMEOUT_MS), session);
// Created before the app renders: its sign-out listener must run before the
// app's, so the signed-out screen can show how many edits were not sent.
const editing = createEditing({
  bff,
  store,
  loader,
  session,
  prefs: storage,
  syncStorage,
  upload: (req) => sendUpload(uploadBff, req),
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
  get: () => getTheme({ storage }),
  set: (theme: Parameters<typeof setTheme>[0]) => setTheme(theme, { storage, root: document.documentElement }),
};
const deps: AppDeps = { store, session, loader, bff, editing, appearance };

createRoot(document.getElementById("root")!).render(
  <ErrorBoundary onSignOut={() => session.logout()} onReload={() => window.location.reload()}>
    <AppContext.Provider value={deps}>
      <App />
    </AppContext.Provider>
  </ErrorBoundary>,
);
