import { useEffect, useMemo, useState } from "react";
import type { MirrorStore } from "../../sync/store.ts";
import type { Edits } from "../edits.ts";
import type { Prefs } from "../host.ts";
import type { Loader } from "../loader.ts";
import { dateLabel, splitListName } from "../model.ts";
import {
  type StartCounts,
  type SuggestionKind,
  type SuggestionSection,
  laterCatchUpDay,
  myDaySuggestions,
  pagingButtons,
  readStartCounts,
  sectionTitle,
  writeStartCount,
} from "../suggestions.ts";
import { useStoreKey } from "../use-store.ts";
import { BackIcon, LightbulbIcon, PlusIcon, XIcon } from "./icons.tsx";
import { RouteLink } from "./RouteLink.tsx";
import { CompleteButton } from "./TaskRow.tsx";

const KINDS: { kind: SuggestionKind; label: string }[] = [
  { kind: "yesterday", label: "Yesterday" },
  { kind: "later", label: "Later" },
  { kind: "earlier", label: "Earlier" },
  { kind: "recent", label: "Recently added" },
];

/**
 * My Day's suggestions (the lightbulb), in the detail pane's place: tasks to
 * add to today, in To Do's sections (suggestions.ts). Each section shows its
 * starting count, then Show More, Show All and Show Fewer; the starting counts
 * are set at the foot of the panel and kept on this device.
 */
export function Suggestions({
  hidden,
  store,
  today,
  timeZone,
  loader,
  prefs,
  edits,
  onClose,
}: {
  /** Kept mounted but hidden while a task opened from it is shown, so its paging and scroll survive. */
  hidden: boolean;
  store: MirrorStore;
  today: string;
  timeZone: string;
  loader: Pick<Loader, "catchUpDay" | "rememberCatchUpDay">;
  prefs: Prefs | null;
  edits: Pick<Edits, "setCompleted" | "setMyDay">;
  onClose: () => void;
}) {
  const tasksV = useStoreKey(store, "tasks");
  const listsV = useStoreKey(store, "lists");
  // undefined until storage answers, so Yesterday isn't shown from an older day first.
  const [remembered, setRemembered] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void loader.catchUpDay().then((d) => live && setRemembered(d));
    return () => {
      live = false;
    };
  }, [loader]);

  const sections = useMemo(
    () => (remembered === undefined ? null : myDaySuggestions(store, { today, timeZone, remembered })),
    [store, today, timeZone, remembered, tasksV, listsV],
  );
  useEffect(() => {
    if (sections === null || remembered === undefined) return;
    const next = laterCatchUpDay(sections, remembered);
    if (next === null) return;
    setRemembered(next);
    void loader.rememberCatchUpDay(next);
  }, [sections, remembered, loader]);

  const [starts, setStarts] = useState<StartCounts>(() => readStartCounts(prefs));
  // The count each section was grown or shrunk to; absent: its start.
  const [chosen, setChosen] = useState<Partial<Record<SuggestionKind, number>>>({});
  const [settingsOpen, setSettingsOpen] = useState(false);

  return (
    <aside className="detail-pane suggestions" aria-label="Suggestions" hidden={hidden}>
      <header className="pane-header detail-header">
        <button type="button" className="back" onClick={onClose}>
          <BackIcon /> My Day
        </button>
        <h2 className="suggestions-title">Suggestions</h2>
        <button type="button" className="icon-button close-suggestions" onClick={onClose} aria-label="Hide suggestions" title="Hide suggestions">
          <XIcon />
        </button>
      </header>
      <div className="detail-scroll">
        {sections === null ? null : sections.length === 0 ? (
          <div className="suggestions-empty">
            <LightbulbIcon />
            <p>No suggestions</p>
            <p className="small">Nothing due soon, nothing recent, and nothing left from an earlier My Day.</p>
          </div>
        ) : (
          sections.map((s) => (
            <SuggestionGroup
              key={s.kind}
              store={store}
              section={s}
              today={today}
              start={starts[s.kind]}
              chosen={chosen[s.kind] ?? null}
              onChoose={(n) => setChosen((c) => ({ ...c, [s.kind]: n ?? undefined }))}
              edits={edits}
            />
          ))
        )}
        <section className="suggestion-settings">
          <button type="button" className="text-button" aria-expanded={settingsOpen} onClick={() => setSettingsOpen((o) => !o)}>
            {settingsOpen ? "Hide settings" : "Settings"}
          </button>
          {settingsOpen && (
            <fieldset>
              <legend>Tasks shown at first (0 shows all)</legend>
              {KINDS.map(({ kind, label }) => (
                <CountInput
                  key={kind}
                  label={label}
                  value={starts[kind]}
                  onCommit={(n) => {
                    setStarts(writeStartCount(prefs, kind, n));
                    setChosen((c) => ({ ...c, [kind]: undefined }));
                  }}
                />
              ))}
            </fieldset>
          )}
        </section>
      </div>
    </aside>
  );
}

/**
 * A starting count: typed freely (it may be empty while editing), kept on
 * blur or Enter when it is a whole number from 0 to 999, else put back.
 */
function CountInput({ label, value, onCommit }: { label: string; value: number; onCommit: (n: number) => void }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = () => {
    const n = Number(draft.trim());
    if (draft.trim() !== "" && Number.isInteger(n) && n >= 0 && n <= 999) {
      if (n !== value) onCommit(n);
      setDraft(String(n));
    } else setDraft(String(value));
  };
  return (
    <label>
      <span>{label}</span>
      <input
        type="number"
        inputMode="numeric"
        min={0}
        max={999}
        step={1}
        value={draft}
        onChange={(e) => setDraft(e.currentTarget.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
      />
    </label>
  );
}

function SuggestionGroup({
  store,
  section,
  today,
  start,
  chosen,
  onChoose,
  edits,
}: {
  store: MirrorStore;
  section: SuggestionSection;
  today: string;
  start: number;
  chosen: number | null;
  onChoose: (count: number | null) => void;
  edits: Pick<Edits, "setCompleted" | "setMyDay">;
}) {
  const total = section.tasks.length;
  const paging = pagingButtons(total, start, chosen);
  const title = sectionTitle(section, today);
  return (
    <section className="suggestion-section" aria-label={title}>
      <h3>{title}</h3>
      <ul>
        {section.tasks.slice(0, paging.shown).map((t) => {
          const list = t.list_id === null ? undefined : store.list(t.list_id);
          const due = t.due === null ? null : dateLabel(t.due, today);
          return (
            <li key={t.id} className="task-card suggestion" data-task={t.id}>
              <CompleteButton done={false} title={t.title} onToggle={() => edits.setCompleted(t.id, true)} />
              <RouteLink to={{ view: "smart", list: "my_day", task: t.id }} className="task-link">
                <span className="task-text">
                  <span className="task-title">{t.title}</span>
                  <span className="task-meta">
                    {list && <span>{splitListName(list.name ?? "Untitled list").title}</span>}
                    {due && <span className={`due-${due.tone}`}>{due.text}</span>}
                  </span>
                </span>
              </RouteLink>
              <button
                type="button"
                className="icon-button add-to-my-day"
                onClick={() => edits.setMyDay(t.id, true)}
                aria-label={`Add “${t.title}” to My Day`}
                title="Add to My Day"
              >
                <PlusIcon />
              </button>
            </li>
          );
        })}
      </ul>
      {(paging.more !== null || paging.fewer) && (
        <p className="suggestion-paging">
          {paging.more !== null && (
            <button type="button" className="text-button" onClick={() => onChoose(paging.more)}>
              Show More
            </button>
          )}
          {paging.all && (
            <button type="button" className="text-button" onClick={() => onChoose(total)}>
              Show All {total}
            </button>
          )}
          {paging.fewer && (
            <button type="button" className="text-button" onClick={() => onChoose(null)}>
              Show Fewer
            </button>
          )}
        </p>
      )}
    </section>
  );
}
