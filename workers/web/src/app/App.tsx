import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { MirrorStore } from "../sync/store.ts";
import { type Loader, adaptersOn, canArrangeLists, canReorderSteps, canUploadAttachments, myDayOn, watchFocus } from "./loader.ts";
import { watchLive } from "./live.ts";
import { type TaskView, signedOutLines } from "./model.ts";
import { type Route, currentRoute, navigate, replaceRoute, subscribeRoute } from "./route.ts";
import { type Editing, flushWithin } from "./editing.ts";
import { exportAllTasks, exportNotice } from "./export.ts";
import { useToday } from "./use-today.ts";
import { SearchDetail, SearchPane } from "./views/Search.tsx";
import { EditStatus, type UpdateWatch } from "./views/Notice.tsx";
import { ImagePreview } from "./views/ImagePreview.tsx";
import { SignInControls } from "./views/SignIn.tsx";
import { AppearanceSelect, type Appearance } from "./views/AppearanceSelect.tsx";
import { AdapterLinks, AdapterSettings, useAdapters } from "./views/AdapterSettings.tsx";
import { ProblemBar } from "./views/ProblemBar.tsx";
import { Sidebar, afterListDelete, openTaskListId } from "./views/Sidebar.tsx";
import { Suggestions } from "./views/Suggestions.tsx";
import { TaskDetail } from "./views/TaskDetail.tsx";
import { TaskList } from "./views/TaskList.tsx";
import type { Host } from "./host.ts";
import { type Connectivity, networkUp } from "./offline.ts";
import { type StartState, type StorageGate, afterHello, createStart, reconnect, retryUnfinishedStart } from "./start.ts";

// How often a shown page reads /sync/info again (adapter problems, SYNC-API 5.8).
const INFO_REFRESH_MS = 5 * 60_000;

export interface AppDeps {
  host: Host;
  store: MirrorStore;
  loader: Loader;
  editing: Editing;
  appearance: Appearance;
  /** The check that the saved data is this server's; the first pull waits for it. */
  gate: StorageGate;
  /** Whether the page can reach the server: the one source for the offline line and the file limits. */
  connectivity: Connectivity;
  /** What the last page dropped: edits a switch to another server discarded, uploads another tab's takeover lost. null when none. */
  droppedText: string | null;
  /** A new version of the app waiting to take over; the host's (the page's service worker). */
  updates: UpdateWatch;
  /** Edits are kept in storage, so they outlive a reload; false on memory storage. */
  storageKeepsEdits: boolean;
}

export const AppContext = createContext<AppDeps | null>(null);

function useApp(): AppDeps {
  const deps = useContext(AppContext);
  if (!deps) throw new Error("App rendered outside AppContext");
  return deps;
}

type State = StartState | { status: "signed_out" };

/** What the page shows until its tasks are there: also main.tsx's, while storage opens. */
export function LoadingPage() {
  return <p className="status-page">Loading your tasks…</p>;
}

export function App() {
  const { host, loader, gate, connectivity, editing } = useApp();
  const { session } = host;
  // Saved rows show at once; start.ts reaches the network after the first render.
  const [state, setState] = useState<State>(() =>
    session.signedOut ? { status: "signed_out" } : loader.hydrated() ? { status: "ready", offline: false } : { status: "loading" },
  );
  const status = state.status;
  const offline = state.status === "ready" && state.offline;

  useEffect(() => session.onSignedOut(() => setState({ status: "signed_out" })), [session]);

  const starter = useMemo(
    () => createStart({ session, loader, gate, report: (kind) => connectivity.reportPull(kind) }, setState),
    [session, loader, gate, connectivity],
  );
  const start = useCallback(() => void starter.run(), [starter]);

  useEffect(() => {
    start();
  }, [start]);

  // After a failed pull, try again when the browser says the network is back
  // or the window gains focus. A start that never finished runs again;
  // a live page only pulls (reconnect); waiting edits go now either way. The
  // push socket's hello does the same for a server that was down while the
  // browser was online, and the online event also reconnects the socket at
  // once (live.ts), so its hello retries even when the online event came
  // before the network carried requests.
  const offlineRef = useRef(offline);
  offlineRef.current = offline;
  const connection = useSyncExternalStore(connectivity.subscribe, connectivity.state);
  const unreachable = offline || connection !== "online";
  useEffect(() => {
    if (!unreachable) return;
    const retry = () =>
      reconnect({ startUnfinished: offlineRef.current, start, reload: () => loader.reload(), flush: () => editing.outbox.flush() });
    window.addEventListener("online", retry);
    window.addEventListener("focus", retry);
    return () => {
      window.removeEventListener("online", retry);
      window.removeEventListener("focus", retry);
    };
  }, [unreachable, start, loader, editing]);

  // A start that failed while the browser still says it's online gets no
  // online event: try it again every 30 s while visible, until it finishes.
  useEffect(() => {
    if (!offline) return;
    return retryUnfinishedStart(starter, document, () => offlineRef.current);
  }, [offline, starter]);

  useEffect(() => {
    if (status !== "ready") return;
    const stopActivity = session.watch();
    const stopFocus = watchFocus(loader, window);
    // The push socket says when to pull; the 30 s poll runs while it isn't open.
    const stopLive = watchLive({
      loader,
      session,
      doc: document,
      openSocket: () => host.openSocket(),
      hiddenCloseMs: host.hiddenSocketCloseMs,
      schedule: (fn, ms) => {
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      },
      random: Math.random,
      log: (e) => console.warn("push", e),
      onHello: () => {
        afterHello({ startUnfinished: offlineRef.current, start, flush: () => editing.outbox.flush() });
        // /sync/info isn't in the feed: an adapter's problem arrives by reading it again.
        void loader.refreshInfo().catch(() => undefined);
      },
      online: window,
    });
    // And every 5 minutes while the page is shown, for a problem that begins between hellos.
    const infoTimer = setInterval(() => {
      if (document.visibilityState === "visible") void loader.refreshInfo().catch(() => undefined);
    }, INFO_REFRESH_MS);
    return () => {
      stopActivity();
      stopFocus();
      stopLive();
      clearInterval(infoTimer);
    };
  }, [status, host, session, loader, start, editing]);

  switch (status) {
    case "loading":
      return <LoadingPage />;
    case "signed_out":
      return <SignedOut />;
    case "error":
      // Storage that can't be used on this page is tried again by a page load.
      return (
        <LoadFailed
          onRetry={state.reload ? () => window.location.reload() : start}
          onSignOut={() => session.signOut()}
        />
      );
    case "ready":
      return <Ready />;
  }
}

/**
 * The load failed. Sign out is the way out when retrying can't help, as
 * when Cloudflare Access in front of the server ended its session; a
 * finished sign-out shows the signed-out page through onSignedOut.
 */
function LoadFailed({ onRetry, onSignOut }: { onRetry: () => void; onSignOut: () => Promise<void> }) {
  const [signOutFailed, setSignOutFailed] = useState(false);
  return (
    <main className="status-page">
      <p>Your tasks didn't load. Check your connection, then try again.</p>
      <button type="button" onClick={onRetry}>
        Try again
      </button>{" "}
      <button
        type="button"
        onClick={() => {
          setSignOutFailed(false);
          onSignOut().catch((e: unknown) => {
            console.error("sign-out failed", e);
            setSignOutFailed(true);
          });
        }}
      >
        Sign out
      </button>
      {signOutFailed && <p className="small">Sign-out didn't finish. Try again.</p>}
    </main>
  );
}

export function SignedOut() {
  const { host, editing } = useApp();
  const { session } = host;
  const returnTo = window.location.pathname + window.location.search;
  // After an expiry the edits wait in storage for the next sign-in
  // (editing.ts); Sign out here deletes them instead.
  const [discard, setDiscard] = useState<"no" | "running" | "done" | "failed">("no");
  const expired = session.signOutReason === "expired";
  const lines = signedOutLines({
    reason: session.signOutReason,
    lapsedEdits: editing.lapsedEdits(),
    droppedUploads: editing.droppedUploads(),
    discarded: editing.discarded(),
    discardedSaved: discard === "done",
  });
  return (
    <main className="status-page">
      <h1>Potem</h1>
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
      <SignInControls session={session} returnTo={returnTo} />
      {expired && discard !== "done" && (
        <>
          {" "}
          <button
            type="button"
            className="text-button link"
            disabled={discard === "running"}
            onClick={() => {
              setDiscard("running");
              session.discardSaved().then(
                () => setDiscard("done"),
                (e: unknown) => {
                  console.error("sign-out failed", e);
                  setDiscard("failed");
                },
              );
            }}
          >
            {discard === "running" ? "Signing out…" : "Sign out"}
          </button>
        </>
      )}
      {discard === "failed" && <p className="small">Sign-out didn't finish. Try again.</p>}
    </main>
  );
}

function useRoute(): Route {
  // The URL string is the snapshot: it compares equal while the route is unchanged.
  const url = useSyncExternalStore(subscribeRoute, () => window.location.pathname + window.location.search);
  return useMemo(() => currentRoute(), [url]);
}

/**
 * The three panes: sidebar, task list, task detail. Below 900 px one shows at
 * a time (styles.css): the detail when a task is open, else the sidebar or the
 * list, with a back control on each.
 */
function Ready() {
  const { host, store, loader, editing, appearance, droppedText, connectivity, updates, storageKeepsEdits } = useApp();
  const online = networkUp(useSyncExternalStore(connectivity.subscribe, connectivity.state));
  const { session, transport } = host;
  const route = useRoute();
  const today = useToday(loader);
  // Pending edits are shown against the owner's today ("due today", My Day).
  useEffect(() => editing.refreshContext(), [editing, today]);
  const timeZone = loader.info()?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const myDay = myDayOn(loader.info());
  const uploads = canUploadAttachments(loader.info()) ? editing.uploads : undefined;
  const adapters = useAdapters(transport.api, adaptersOn(loader.info()));
  const [sidebarShown, setSidebarShown] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);

  // One object per shown list, so rows (memoized on it) don't re-render when only ?task changes.
  const smart = route.view === "smart" ? route.list : null;
  const listId = route.view === "list" ? route.id : null;
  const view = useMemo<TaskView | null>(
    () => (smart !== null ? { view: "smart", list: smart } : listId !== null ? { view: "list", id: listId } : null),
    [smart, listId],
  );
  const task = route.view === "adapter" ? null : (route.task ?? null);
  // My Day's suggestions take the detail pane while no task is open there;
  // opening one of them shows its task, and closing that brings them back.
  const [suggestOpen, setSuggestOpen] = useState(false);
  const myDayShown = route.view === "smart" && route.list === "my_day" && myDay;
  // Leaving My Day closes them, so coming back shows My Day itself (on a narrow screen they'd cover it).
  useEffect(() => {
    if (!myDayShown) setSuggestOpen(false);
  }, [myDayShown]);
  const suggesting = myDayShown && suggestOpen && task === null;
  // The lightbulb shows the suggestions (closing an open task, which they then
  // replace) or, when they are showing, hides them.
  const toggleSuggestions = () => {
    if (suggesting) return setSuggestOpen(false);
    setSuggestOpen(true);
    if (task !== null) replaceRoute({ view: "smart", list: "my_day" });
  };
  const pane = task !== null || suggesting ? "detail" : sidebarShown ? "sidebar" : "list";

  const [signingOut, setSigningOut] = useState(false);
  const signOut = () => {
    setSignOutFailed(false);
    setSigningOut(true);
    // Unsent edits get up to 3 s to go first (pressing the button has
    // already blurred and saved an open edit box); what is still unsent is
    // then discarded and counted on the signed-out screen.
    flushWithin(editing.outbox)
      .then(() => session.signOut())
      .catch((e: unknown) => {
        console.error("sign-out failed", e);
        setSignOutFailed(true);
      })
      .finally(() => setSigningOut(false));
  };
  const [exporting, setExporting] = useState(false);
  const [exportLine, setExportLine] = useState<string | null>(null);
  const exportTasks = () => {
    setExportLine(null);
    setExporting(true);
    // The pending edits and their context are read here, synchronously; the
    // export reads nothing else from this page.
    exportAllTasks({
      api: transport.api,
      readThemeImage: (id) => transport.readThemeImage(id),
      saveFile: (...a) => host.saveFile(...a),
      session,
      online,
      pending: editing.outbox.pending(),
      context: editing.pendingContext(),
      // The store is sealed when the session ends and when another tab's Use here takes the data.
      stillCurrent: () => !session.signedOut && !store.sealed,
    })
      .then((r) => setExportLine(exportNotice(r)))
      .catch((e: unknown) => {
        // A session that ended meanwhile shows the signed-out screen instead.
        if (session.signedOut) return;
        console.error("export failed", e);
        setExportLine(exportNotice("failed"));
      })
      .finally(() => setExporting(false));
  };
  const onOpenAttachment = (id: string, name: string) => {
    void transport.saveAttachment(id, name);
  };
  // The session check comes first for a preview too (previewAttachment): the
  // <img> request can't refresh a token that ran out.
  const [preview, setPreview] = useState<{ id: string; href: string; name: string } | null>(null);
  // Any navigation (Back included) closes it: the file belongs to the task that was open.
  useEffect(() => setPreview(null), [route]);
  const onPreviewAttachment = (id: string, name: string) => {
    void transport.previewAttachment(id).then((href) => {
      if (href !== null) setPreview({ id, href, name });
    });
  };
  const closeTask = () => {
    // Replaced, not pushed: closing a task shouldn't grow the history stack.
    if (route.view !== "adapter") replaceRoute({ ...route, task: undefined });
  };

  return (
    <div className="app" data-pane={pane} data-detail={task !== null || suggesting ? "open" : "closed"}>
      <ProblemBar store={store} current={route.view === "adapter" ? route.id : null} />
      <Sidebar
        store={store}
        route={route}
        today={today}
        onNavigate={() => setSidebarShown(false)}
        edits={editing.edits}
        canArrange={canArrangeLists(loader.info())}
        onListCreated={(sid) => {
          navigate({ view: "list", id: sid });
          setSidebarShown(false);
        }}
        onDeletingList={(sid) => {
          // Replaced, not pushed: Back shouldn't lead to the deleted list or task.
          const next = afterListDelete(route, sid, openTaskListId(route, store));
          if (next !== route) replaceRoute(next);
        }}
        footer={
          <>
            <button type="button" className="export-all" onClick={exportTasks} disabled={exporting}>
              {exporting ? "Exporting…" : "Export All Tasks"}
            </button>
            {exportLine !== null && <p className="small">{exportLine}</p>}
            <div className="side-footer-row">
              <button type="button" className="sign-out" onClick={signOut} disabled={signingOut}>
                {signingOut ? "Signing out…" : "Sign out"}
              </button>
              <AppearanceSelect appearance={appearance} />
            </div>
            <AdapterLinks adapters={adapters} current={route.view === "adapter" ? route.id : null} />
            {signOutFailed && <p className="small">Sign-out didn't finish. Try again.</p>}
          </>
        }
      />
      {route.view === "adapter" ? (
        <AdapterSettings
          key={route.id}
          id={route.id}
          api={transport.api}
          sealSecret={(...a) => host.sealSecret(...a)}
          refreshInfo={() => loader.refreshInfo()}
          today={today}
          timeZone={timeZone}
          onBack={() => navigate({ view: "smart", list: "my_day" })}
        />
      ) : view !== null ? (
        <TaskList
          key={view.view === "smart" ? view.list : view.id}
          store={store}
          view={view}
          today={today}
          timeZone={timeZone}
          selectedTask={task}
          edits={editing.edits}
          notices={editing.notices}
          myDay={myDay}
          suggestions={myDayShown ? { open: suggesting, onToggle: toggleSuggestions } : undefined}
          onBack={() => setSidebarShown(true)}
        />
      ) : (
        route.view === "search" && (
          <SearchPane
            store={store}
            api={transport.api}
            route={route}
            today={today}
            timeZone={timeZone}
            edits={editing.edits}
            onBack={() => setSidebarShown(true)}
          />
        )
      )}
      {task !== null &&
        (route.view === "search" ? (
          <SearchDetail
            store={store}
            api={transport.api}
            id={task}
            today={today}
            timeZone={timeZone}
            onBack={closeTask}
            attachmentUrl={transport.attachmentUrl}
            onOpenAttachment={onOpenAttachment}
            onPreviewAttachment={onPreviewAttachment}
            edits={editing.edits}
            myDay={myDay}
            stepOrder={canReorderSteps(loader.info())}
            uploads={uploads}
            online={online}
          />
        ) : (
          <TaskDetail
            store={store}
            id={task}
            today={today}
            timeZone={timeZone}
            onBack={closeTask}
            backTo={myDayShown && suggestOpen ? "Suggestions" : undefined}
            attachmentUrl={transport.attachmentUrl}
            onOpenAttachment={onOpenAttachment}
            onPreviewAttachment={onPreviewAttachment}
            edits={editing.edits}
            myDay={myDay}
            stepOrder={canReorderSteps(loader.info())}
            uploads={uploads}
            online={online}
            onDeleted={closeTask}
          />
        ))}
      {myDayShown && suggestOpen && (
        <Suggestions
          hidden={task !== null}
          store={store}
          today={today}
          timeZone={timeZone}
          loader={loader}
          prefs={host.prefs}
          edits={editing.edits}
          onClose={() => setSuggestOpen(false)}
        />
      )}
      {preview !== null && (
        <ImagePreview
          key={preview.href}
          href={preview.href}
          name={preview.name}
          onDownload={() => onOpenAttachment(preview.id, preview.name)}
          onClose={() => setPreview(null)}
        />
      )}
      <EditStatus outbox={editing.outbox} notices={editing.notices} connectivity={connectivity} message={droppedText} update={updates} stored={storageKeepsEdits} />
    </div>
  );
}
