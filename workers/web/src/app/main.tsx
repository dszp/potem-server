import { createRoot } from "react-dom/client";
import "./styles.css";
import { MirrorStore } from "../sync/store.ts";
import { App, AppContext, type AppDeps } from "./App.tsx";
import { blockStrayFileDrops } from "./drag.ts";
import { dirtyEditors } from "./edit-session.ts";
import { createEditing, watchOnline } from "./editing.ts";
import { createLoader } from "./loader.ts";
import { getTheme, setTheme } from "./theme.ts";
import { createWebHostParts } from "./web-host.ts";
import { ErrorBoundary } from "./views/ErrorBoundary.tsx";

// One mirror, host, loader and outbox per page. The mirror lives only in memory: a
// reload pulls again, and the session's data_key is not used yet.
const store = new MirrorStore();
const { host, client: session, bff } = createWebHostParts({ win: window, store });
const loader = createLoader(bff, store, session, host.storage);
// Created before the app renders: its sign-out listener must run before the
// app's, so the signed-out screen can show how many edits were not sent.
const editing = createEditing({
  bff,
  store,
  loader,
  session,
  prefs: host.prefs,
  syncStorage: host.storage,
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
const deps: AppDeps = { store, session, loader, bff, editing, appearance };

createRoot(document.getElementById("root")!).render(
  <ErrorBoundary onSignOut={() => session.logout()} onReload={() => window.location.reload()}>
    <AppContext.Provider value={deps}>
      <App />
    </AppContext.Provider>
  </ErrorBoundary>,
);
