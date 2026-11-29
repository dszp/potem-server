import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import type { MirrorStore } from "../sync/store.ts";
import { type Loader, canArrangeLists, canReorderSteps, canUploadAttachments, myDayOn, watchFocus } from "./loader.ts";
import { watchLive } from "./live.ts";
import { type TaskView, droppedUploadsText, lapsedEditsText, unsavedEditsText } from "./model.ts";
import { type Route, currentRoute, navigate, replaceRoute, subscribeRoute } from "./route.ts";
import { type Editing, flushWithin } from "./editing.ts";
import { useToday } from "./use-today.ts";
import { SearchDetail, SearchPane } from "./views/Search.tsx";
import { EditStatus } from "./views/Notice.tsx";
import { ImagePreview } from "./views/ImagePreview.tsx";
import { AppearanceSelect, type Appearance } from "./views/AppearanceSelect.tsx";
import { Sidebar, afterListDelete, openTaskListId } from "./views/Sidebar.tsx";
import { TaskDetail } from "./views/TaskDetail.tsx";
import { TaskList } from "./views/TaskList.tsx";
import { type Host, SignedOutError } from "./host.ts";

export interface AppDeps {
  host: Host;
  store: MirrorStore;
  loader: Loader;
  editing: Editing;
  appearance: Appearance;
}

export const AppContext = createContext<AppDeps | null>(null);

function useApp(): AppDeps {
  const deps = useContext(AppContext);
  if (!deps) throw new Error("App rendered outside AppContext");
  return deps;
}

type Status = "loading" | "signed_out" | "error" | "ready";

export function App() {
  const { host, loader } = useApp();
  const { session } = host;
  const [status, setStatus] = useState<Status>(session.signedOut ? "signed_out" : "loading");

  useEffect(() => session.onSignedOut(() => setStatus("signed_out")), [session]);

  const start = useCallback(async () => {
    setStatus("loading");
    try {
      if (!(await session.ensureFresh())) return; // onSignedOut has set the status
      await loader.load();
      if (!session.signedOut) setStatus("ready");
    } catch (e) {
      if (e instanceof SignedOutError || session.signedOut) return;
      console.error("loading failed", e);
      setStatus("error");
    }
  }, [session, loader]);

  useEffect(() => {
    void start();
  }, [start]);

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
    });
    return () => {
      stopActivity();
      stopFocus();
      stopLive();
    };
  }, [status, host, session, loader]);

  switch (status) {
    case "loading":
      return <p className="status-page">Loading your tasks…</p>;
    case "signed_out":
      return <SignedOut />;
    case "error":
      return <LoadFailed onRetry={() => void start()} onSignOut={() => session.signOut()} />;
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

function SignedOut() {
  const { host, editing } = useApp();
  const returnTo = window.location.pathname + window.location.search;
  // An explicit sign-out drops edits the server hadn't received; an expired
  // session keeps them for the next sign-in (editing.ts).
  const lines =
    host.session.signOutReason === "expired"
      ? [lapsedEditsText(editing.lapsedEdits()), droppedUploadsText(editing.droppedUploads())]
      : [unsavedEditsText(editing.discarded())];
  return (
    <main className="status-page">
      <h1>Potem</h1>
      {lines.map((line) => line && <p key={line}>{line}</p>)}
      <button type="button" className="text-button link" onClick={() => host.session.signIn(returnTo)}>
        Sign in
      </button>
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
  const { host, store, loader, editing, appearance } = useApp();
  const { session, transport } = host;
  const route = useRoute();
  const today = useToday(loader);
  // Pending edits are shown against the owner's today ("due today", My Day).
  useEffect(() => editing.refreshContext(), [editing, today]);
  const timeZone = loader.info()?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const myDay = myDayOn(loader.info());
  const uploads = canUploadAttachments(loader.info()) ? editing.uploads : undefined;
  const [sidebarShown, setSidebarShown] = useState(false);
  const [signOutFailed, setSignOutFailed] = useState(false);

  // One object per shown list, so rows (memoized on it) don't re-render when only ?task changes.
  const smart = route.view === "smart" ? route.list : null;
  const listId = route.view === "list" ? route.id : null;
  const view = useMemo<TaskView | null>(
    () => (smart !== null ? { view: "smart", list: smart } : listId !== null ? { view: "list", id: listId } : null),
    [smart, listId],
  );
  const task = route.task ?? null;
  const pane = task !== null ? "detail" : sidebarShown ? "sidebar" : "list";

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
    replaceRoute({ ...route, task: undefined });
  };

  return (
    <div className="app" data-pane={pane} data-detail={task !== null ? "open" : "closed"}>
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
            <div className="side-footer-row">
              <button type="button" className="sign-out" onClick={signOut} disabled={signingOut}>
                {signingOut ? "Signing out…" : "Sign out"}
              </button>
              <AppearanceSelect appearance={appearance} />
            </div>
            {signOutFailed && <p className="small">Sign-out didn't finish. Try again.</p>}
          </>
        }
      />
      {view !== null ? (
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
          />
        ) : (
          <TaskDetail
            store={store}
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
            onDeleted={closeTask}
          />
        ))}
      {preview !== null && (
        <ImagePreview
          key={preview.href}
          href={preview.href}
          name={preview.name}
          onDownload={() => onOpenAttachment(preview.id, preview.name)}
          onClose={() => setPreview(null)}
        />
      )}
      <EditStatus outbox={editing.outbox} notices={editing.notices} />
    </div>
  );
}
