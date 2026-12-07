import { type ReactNode, useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { ApiFetch, Host } from "../host.ts";
import {
  type AdapterEntry,
  type FormRow,
  type ListRefValue,
  type SettingsAnswer,
  PLANNED_SHOWN,
  STATE_LABELS,
  codeText,
  fieldsLocked,
  formatWhen,
  formRows,
  removeConfirmed,
  tokenWarning,
} from "../adapter-form.ts";
import { loadAdapters, loadSettings, refreshQuietly, runAdapterAction, saveSettings } from "../adapter-api.ts";
import {
  type Notice,
  type PageState,
  type PlainAction,
  type PollResult,
  type PollState,
  type RemoveFlow,
  POLL_BASE_MS,
  adoptAnswer,
  afterAction,
  afterPoll,
  afterRemoveConfirm,
  afterRemovePreview,
  removeRequestBody,
  afterSave,
  dropRow,
  edit,
  editSecret,
  emptyPage,
  isBusyState,
  pollDelayMs,
  pollStart,
  refreshStatus,
  tickReady,
} from "../adapter-page.ts";
import { RouteLink } from "./RouteLink.tsx";

export type { Notice } from "../adapter-page.ts";

const NEW_LIST = "__new__";

// --- the entry in the sidebar's footer ---------------------------------------------

/** One link per adapter, to its settings page. Nothing when the server lists none. */
export function AdapterLinks({ adapters, current }: { adapters: ReadonlyArray<Pick<AdapterEntry, "id" | "name">>; current: string | null }) {
  if (adapters.length === 0) return null;
  return (
    <nav className="adapter-links" aria-label="Adapters">
      {adapters.map((a) => (
        <RouteLink key={a.id} to={{ view: "adapter", id: a.id }} current={a.id === current} className="adapter-link">
          {a.name} settings
        </RouteLink>
      ))}
    </nav>
  );
}

/** The server's adapters, read once when `enabled`; empty until then and when the read fails. */
export function useAdapters(api: ApiFetch, enabled: boolean): AdapterEntry[] {
  const [adapters, setAdapters] = useState<AdapterEntry[]>([]);
  useEffect(() => {
    if (!enabled) {
      setAdapters([]);
      return;
    }
    const ctl = new AbortController();
    void loadAdapters(api, ctl.signal).then((r) => {
      if (r.ok && !ctl.signal.aborted) setAdapters(r.adapters);
    });
    return () => ctl.abort();
  }, [api, enabled]);
  return adapters;
}

// --- the form ------------------------------------------------------------------------

export interface FormProps {
  answer: SettingsAnswer;
  values: Record<string, unknown>;
  /** What the owner typed into secret fields, by field id. Never filled from the server. */
  secrets: Record<string, string>;
  /** Inline errors by the field's dotted path. */
  errors: Record<string, string>;
  disabled: boolean;
  onValue(keys: string[], value: unknown): void;
  onRemoveRow?(keys: string[]): void;
  onSecret(fieldId: string, text: string): void;
}

const domId = (path: string) => `af-${path.replace(/[^A-Za-z0-9_-]/g, "_")}`;

/** The ids a field's help and error text carry, and the aria props that tie them to the control. */
function describe(row: FormRow, p: FormProps) {
  const id = domId(row.path);
  const error = p.errors[row.path];
  const ids = [row.help !== undefined ? `${id}-help` : null, error !== undefined ? `${id}-error` : null].filter((x) => x !== null);
  return {
    id,
    aria: {
      "aria-describedby": ids.length > 0 ? ids.join(" ") : undefined,
      "aria-invalid": error !== undefined ? true : undefined,
    },
    notes: (
      <>
        {row.help !== undefined && (
          <span id={`${id}-help`} className="field-help">
            {row.help}
          </span>
        )}
        {error !== undefined && (
          <span id={`${id}-error`} className="field-error" role="alert">
            {error}
          </span>
        )}
      </>
    ),
  };
}

function ListRefInput({ row, p }: { row: Extract<FormRow, { kind: "list_ref" }>; p: FormProps }) {
  const { id, aria, notes } = describe(row, p);
  const isNew = typeof row.value === "object" && row.value !== null;
  const selected = row.value === null ? "" : typeof row.value === "string" ? row.value : NEW_LIST;
  return (
    <div className="field">
      <label htmlFor={id} className="field-label">
        {row.label}
      </label>
      <select
        id={id}
        {...aria}
        value={selected}
        disabled={p.disabled}
        onChange={(e) => {
          const v = e.target.value;
          p.onValue(row.keys, v === "" ? null : v === NEW_LIST ? { new: "" } : v);
        }}
      >
        <option value="">None</option>
        {row.choices.map((c) => (
          <option key={c.sid} value={c.sid}>
            {c.name}
          </option>
        ))}
        {row.missing !== null && <option value={row.missing}>{`${row.missing} (not available)`}</option>}
        <option value={NEW_LIST}>New list…</option>
      </select>
      {isNew && (
        <input
          type="text"
          aria-label={`${row.label}: name of the new list`}
          placeholder="Name of the new list"
          value={(row.value as { new: string }).new}
          disabled={p.disabled}
          onChange={(e) => p.onValue(row.keys, { new: e.target.value } satisfies ListRefValue)}
        />
      )}
      {notes}
    </div>
  );
}

function AddRow({ label, disabled, onAdd }: { label: string; disabled: boolean; onAdd(key: string): void }) {
  const [key, setKey] = useState("");
  return (
    <div className="field-add">
      <input type="text" aria-label={`ID to add to ${label}`} placeholder="ID" value={key} disabled={disabled} onChange={(e) => setKey(e.target.value)} />
      <button
        type="button"
        disabled={disabled || key.trim() === ""}
        onClick={() => {
          onAdd(key.trim());
          setKey("");
        }}
      >
        Add
      </button>
    </div>
  );
}

function Rows({ rows, p }: { rows: FormRow[]; p: FormProps }) {
  return (
    <>
      {rows.map((row) => (
        <Row key={row.path} row={row} p={p} />
      ))}
    </>
  );
}

function Label({ id, children }: { id: string; children: ReactNode }) {
  return (
    <label htmlFor={id} className="field-label">
      {children}
    </label>
  );
}

function Row({ row, p }: { row: FormRow; p: FormProps }) {
  const { id, aria, notes } = describe(row, p);
  switch (row.kind) {
    case "secret":
      return (
        <div className="field">
          <Label id={id}>{row.label}</Label>
          <span className="secret-state">
            {row.set ? "Set" : "Not set"}
            {row.set && row.expires !== null ? `. Expires ${row.expires}` : ""}
          </span>
          {p.answer.public_key === null ? (
            <span className="field-help">This can't be changed while the adapter is being removed.</span>
          ) : (
            <input
              id={id}
              {...aria}
              type="password"
              autoComplete="off"
              placeholder={row.set ? "Paste a new token to replace it" : "Paste the token"}
              value={p.secrets[row.id] ?? ""}
              disabled={p.disabled}
              onChange={(e) => p.onSecret(row.id, e.target.value)}
            />
          )}
          {notes}
        </div>
      );
    case "boolean":
      return (
        <div className="field">
          <div className="field-inline">
            <input id={id} {...aria} type="checkbox" checked={row.value} disabled={p.disabled} onChange={(e) => p.onValue(row.keys, e.target.checked)} />
            <Label id={id}>{row.label}</Label>
          </div>
          {notes}
        </div>
      );
    case "number":
      return (
        <div className="field">
          <Label id={id}>{row.label}</Label>
          <input
            id={id}
            {...aria}
            type="number"
            value={row.value ?? ""}
            min={row.min}
            max={row.max}
            disabled={p.disabled}
            onChange={(e) => p.onValue(row.keys, e.target.value === "" ? null : Number(e.target.value))}
          />
          {notes}
        </div>
      );
    case "date":
      return (
        <div className="field">
          <Label id={id}>{row.label}</Label>
          <input id={id} {...aria} type="date" value={row.value} disabled={p.disabled} onChange={(e) => p.onValue(row.keys, e.target.value === "" ? null : e.target.value)} />
          {notes}
        </div>
      );
    case "text":
      return (
        <div className="field">
          <Label id={id}>{row.label}</Label>
          <input id={id} {...aria} type="text" value={row.value} disabled={p.disabled} onChange={(e) => p.onValue(row.keys, e.target.value)} />
          {notes}
        </div>
      );
    case "list_ref":
      return <ListRefInput row={row} p={p} />;
    case "choice":
      return (
        <div className="field">
          <Label id={id}>{row.label}</Label>
          <select id={id} {...aria} value={row.value} disabled={p.disabled} onChange={(e) => p.onValue(row.keys, e.target.value)}>
            {row.options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          {notes}
        </div>
      );
    case "multi_choice": {
      const hasModes = row.exclusive.length > 0;
      const fieldsOn = row.mode === "fields";
      // Choosing fields waits for a finished dry run (the adapter refuses it otherwise).
      const locked = hasModes && row.exclusive.some((o) => o.value === "dry_run") && fieldsLocked(p.answer.status);
      const toggle = (value: string, on: boolean) =>
        p.onValue(row.keys, on ? [...row.selected, value] : row.selected.filter((v) => v !== value));
      return (
        <fieldset className="field" disabled={p.disabled} id={id} {...aria}>
          <legend className="field-label">{row.label}</legend>
          {hasModes &&
            row.exclusive.map((o) => (
              <label key={o.value} className="field-inline">
                <input type="radio" name={row.path} value={o.value} checked={row.mode === o.value} onChange={() => p.onValue(row.keys, o.value)} />
                <span>{o.label}</span>
              </label>
            ))}
          {hasModes && (
            <label className="field-inline">
              <input type="radio" name={row.path} value="fields" checked={fieldsOn} disabled={locked} onChange={() => p.onValue(row.keys, row.selected)} />
              <span>Fields</span>
            </label>
          )}
          {locked && <span className="field-help">Run a dry run and let it finish before choosing fields.</span>}
          {(fieldsOn || !hasModes) &&
            row.options.map((o) => (
              <label key={o.value} className="field-inline">
                <input type="checkbox" checked={row.selected.includes(o.value)} disabled={locked} onChange={(e) => toggle(o.value, e.target.checked)} />
                <span>{o.label}</span>
              </label>
            ))}
          {notes}
        </fieldset>
      );
    }
    case "group":
      return (
        <fieldset className="field-group" id={id} {...aria}>
          <legend>{row.label}</legend>
          {notes}
          <Rows rows={row.rows} p={p} />
        </fieldset>
      );
    case "repeat":
      return (
        <fieldset className="field-group" id={id} {...aria}>
          <legend>{row.label}</legend>
          {row.rows.map((r) => (
            <fieldset key={r.path} className="field-group field-row">
              <legend>{r.label}</legend>
              <Rows rows={r.rows} p={p} />
              {p.errors[r.path] !== undefined && (
                <span className="field-error" role="alert">
                  {p.errors[r.path]}
                </span>
              )}
              {p.onRemoveRow && !row.fixed && (
                <button type="button" className="text-button link" disabled={p.disabled} onClick={() => p.onRemoveRow?.(r.keys)}>
                  Remove {r.key}
                </button>
              )}
            </fieldset>
          ))}
          {!row.fixed && <AddRow label={row.label} disabled={p.disabled} onAdd={(key) => p.onValue([...row.keys, key], {})} />}
          {notes}
        </fieldset>
      );
  }
}

/** The settings form the adapter's schema describes. */
export function AdapterForm(p: FormProps) {
  const rows = formRows(p.answer.schema.fields, p.values, p.answer.list_choices);
  return (
    <div className="adapter-form">
      <Rows rows={rows} p={p} />
      {p.errors[""] !== undefined && (
        <span className="field-error" role="alert">
          {p.errors[""]}
        </span>
      )}
    </div>
  );
}

// --- the status block ----------------------------------------------------------------

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function AdapterStatus({
  answer,
  name,
  today,
  timeZone,
  notice,
  onReload,
}: {
  answer: SettingsAnswer;
  name: string;
  today: string;
  timeZone: string;
  notice: Notice | null;
  onReload(): void;
}) {
  const s = answer.status;
  const warning = tokenWarning(s.token_expires, today);
  // The adapter reports ids only; the names are the server's own.
  const blocked = (s.last_pass?.blocked_lists ?? []).map((sid) => answer.list_choices.find((c) => c.sid === sid)?.name ?? sid);
  const planned = s.planned_writes;
  const stopped = s.last_pass?.stopped ?? null;
  return (
    <section className="adapter-status" aria-label={`${name} status`}>
      {notice?.kind === "stale" && (
        <p className="notice-line" role="alert">
          These settings changed since you opened them.{" "}
          <button type="button" className="text-button link" onClick={onReload}>
            Reload
          </button>
        </p>
      )}
      {notice?.kind === "message" && (
        <p className={notice.tone === "error" ? "notice-line field-error" : "notice-line"} role={notice.tone === "error" ? "alert" : "status"}>
          {notice.text}
        </p>
      )}
      <p>Status: {STATE_LABELS[s.state] ?? s.state}</p>
      {s.token_needed === "expired" && <p role="alert">The Ninety token expired. Paste a new token with its expiry date and save.</p>}
      {s.token_needed === "refused" && <p role="alert">Ninety refused the token. Test it, or paste a new token and save.</p>}
      <p>
        {s.last_pass === null
          ? "Not synced yet."
          : `Last sync: ${formatWhen(s.last_pass.at, timeZone)}${s.last_pass.errors > 0 ? `, ${plural(s.last_pass.errors, "error", "errors")}` : ""}.`}
      </p>
      {stopped !== null && <p>{codeText(stopped) ?? `The last sync stopped: ${stopped}.`}</p>}
      {s.role !== null && <p>Role: {s.role === "admin" ? "Admin" : "Member"}</p>}
      {blocked.length > 0 && (
        <div>
          <p>Lists not synced yet, because their links haven't all been read:</p>
          <ul>
            {blocked.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </div>
      )}
      {warning !== null && <p className="field-error">{warning}</p>}
      {planned !== null && (
        <div>
          <p>
            Dry run: {plural(planned.length, "change", "changes")} planned.
            {s.dry_run_completed ? " The dry run has finished." : ""}
          </p>
          {planned.length > 0 && (
            <ul>
              {planned
                .slice(-PLANNED_SHOWN)
                .reverse()
                .map((w, i) => (
                  <li key={i}>{`To-do ${w.todo}: ${w.fields.join(", ")} (${w.reason === "owner_deleted" ? "deleted in Potem" : "edited in Potem"})`}</li>
                ))}
              {planned.length > PLANNED_SHOWN && <li>{`and ${planned.length - PLANNED_SHOWN} more`}</li>}
            </ul>
          )}
        </div>
      )}
      {s.removal !== null && (
        <p>
          Removing: {s.removal.done} of {s.removal.total} done.
        </p>
      )}
    </section>
  );
}

// --- the actions ---------------------------------------------------------------------

export function AdapterActions({
  answer,
  name,
  busy,
  remove,
  confirmedDeletions,
  onAction,
  onRemovePreview,
  onTyped,
  onRemove,
}: {
  answer: SettingsAnswer;
  name: string;
  busy: boolean;
  remove: RemoveFlow | null;
  /** The held count the owner already confirmed; the button waits for the count to change. */
  confirmedDeletions: number | null;
  onAction(action: PlainAction): void;
  onRemovePreview(): void;
  onTyped(text: string): void;
  onRemove(): void;
}) {
  const s = answer.status;
  if (s.state === "removing") return null;
  const tokenSet = typeof answer.values.token === "object" && answer.values.token !== null && (answer.values.token as { set?: unknown }).set === true;
  const awaiting = s.pending_deletions > 0 && s.pending_deletions === confirmedDeletions;
  return (
    <section className="adapter-actions" aria-label={`${name} actions`}>
      <div className="adapter-buttons">
        {(s.state === "off" || s.state === "error") && (
          <button type="button" disabled={busy} onClick={() => onAction("enable")}>
            Enable
          </button>
        )}
        {(s.state === "active" || s.state === "error") && (
          <button type="button" disabled={busy} onClick={() => onAction("pause")}>
            Pause
          </button>
        )}
        {s.state === "paused" && (
          <button type="button" disabled={busy} onClick={() => onAction("resume")}>
            Resume
          </button>
        )}
        {tokenSet && (
          <button type="button" disabled={busy} onClick={() => onAction("test_token")}>
            Test token
          </button>
        )}
      </div>
      {s.budget_too_small && <p role="alert">The sync can't finish within its limit of calls per run. Ask whoever runs the server to raise it.</p>}
      {s.secrets_unreadable && <p role="alert">A saved secret can't be read. Paste the Ninety token again, or remove the adapter.</p>}
      {s.pending_deletions > 0 && (
        <div className="adapter-hold">
          <p>{plural(s.pending_deletions, "deletion is", "deletions are")} on hold until you confirm.</p>
          {awaiting ? (
            <p>Confirmed; deletions run at the next sync.</p>
          ) : (
            <button type="button" disabled={busy} onClick={() => onAction("confirm_deletions")}>
              Confirm deletions
            </button>
          )}
        </div>
      )}
      {remove === null ? (
        <button type="button" className="text-button link" disabled={busy} onClick={onRemovePreview}>
          Remove {name}…
        </button>
      ) : (
        <div className="adapter-remove">
          {remove.step === "preview" ? (
            <p>
              Removing {name} deletes {plural(remove.preview.tasks, "task", "tasks")} and {plural(remove.preview.lists, "list", "lists")} it created.
            </p>
          ) : (
            <p>
              {name} isn't answering. You can remove it from the server only: its tasks and lists stay, and its own copy of its settings isn't cleared.
            </p>
          )}
          <div className="field">
            <label htmlFor="adapter-remove-name" className="field-label">
              Type {name} to confirm
            </label>
            <input id="adapter-remove-name" type="text" value={remove.typed} autoComplete="off" onChange={(e) => onTyped(e.target.value)} />
          </div>
          <button type="button" className="danger" disabled={busy || !removeConfirmed(remove.typed, name)} onClick={onRemove}>
            {remove.step === "preview" ? `Remove ${name}` : `Remove ${name} from the server only`}
          </button>
        </div>
      )}
    </section>
  );
}

// --- the page ------------------------------------------------------------------------

type Load = { status: "loading" } | { status: "error"; message: string } | { status: "ready" };

export function AdapterSettings({
  id,
  api,
  sealSecret,
  refreshInfo,
  today,
  timeZone,
  onBack,
}: {
  id: string;
  api: ApiFetch;
  sealSecret: Host["sealSecret"];
  /** Re-reads the server's info (the loader's refreshInfo). */
  refreshInfo: () => Promise<void>;
  today: string;
  timeZone: string;
  onBack(): void;
}) {
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [name, setName] = useState(id);
  // The page's state moves through the pure functions of adapter-page.ts.
  const [page, update] = useReducer((s: PageState, f: (s: PageState) => PageState) => f(s), emptyPage);
  const [working, setWorking] = useState(false);
  const [remove, setRemove] = useState<RemoveFlow | null>(null);
  const [poll, setPoll] = useState<PollState>(pollStart);
  const mounted = useRef(true);
  const workingRef = useRef(false);
  const stateRef = useRef<string>("off");
  const pageRef = useRef(page);
  pageRef.current = page;
  const setBusy = (b: boolean) => {
    workingRef.current = b;
    setWorking(b);
  };

  // The adapter reports its synced fields after the save or action answered,
  // so the read made then can be early: read again when the page closes.
  const refreshRef = useRef(refreshInfo);
  refreshRef.current = refreshInfo;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      void refreshQuietly(refreshRef.current);
    };
  }, []);

  const answer = page.answer;
  stateRef.current = answer?.status.state ?? "off";

  /** The first load, and the owner's reload: the whole answer becomes the form. */
  const loadForm = useCallback(async () => {
    const r = await loadSettings(api, id);
    if (!mounted.current) return;
    if (r.ok) {
      update((s) => ({ ...adoptAnswer(s, r.answer), notice: null }));
      setLoad({ status: "ready" });
    } else setLoad((cur) => (cur.status === "ready" ? cur : { status: "error", message: r.message }));
  }, [api, id]);

  /** After an action: the status and key follow, the form stays as the owner left it. */
  const reloadStatus = useCallback(async () => {
    const r = await loadSettings(api, id);
    if (mounted.current && r.ok) update((s) => refreshStatus(s, r.answer));
  }, [api, id]);

  useEffect(() => {
    setLoad({ status: "loading" });
    setRemove(null);
    setPoll(pollStart);
    void loadForm();
    void loadAdapters(api).then((r) => {
      if (!mounted.current || !r.ok) return;
      const entry = r.adapters.find((a) => a.id === id);
      if (entry) setName(entry.name);
    });
  }, [api, id, loadForm]);

  // While the adapter starts or removes itself its status moves without the
  // owner. One read at a time, spaced by its own delay (backing off after
  // failures), stopping when the state settles, the adapter is gone or reads keep failing.
  const polling = isBusyState(answer?.status.state ?? null) && poll.stopped === null;
  useEffect(() => {
    if (!polling) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight = false;
    let ps = poll;
    let cancelled = false;
    const schedule = () => {
      if (!cancelled) timer = setTimeout(() => void tick(), pollDelayMs(ps.failures));
    };
    const read = async (): Promise<PollResult> => {
      const r = await loadSettings(api, id);
      if (r.ok) return { kind: "ok", answer: r.answer };
      if (r.status === 404) return { kind: "gone" };
      // A read that failed another way may be an adapter the server has already forgotten.
      const list = await loadAdapters(api);
      return list.ok && !list.adapters.some((a) => a.id === id) ? { kind: "gone" } : { kind: "error" };
    };
    const tick = async () => {
      if (!tickReady(inFlight, workingRef.current)) return schedule();
      inFlight = true;
      try {
        const result = await read();
        if (cancelled || !mounted.current) return;
        const next = afterPoll(ps, stateRef.current, result, name);
        ps = next.poll;
        setPoll(next.poll);
        const fresh = next.refresh;
        if (fresh) update((s) => refreshStatus(s, fresh));
        const notice = next.notice;
        if (notice) update((s) => ({ ...s, notice }));
        if (next.poll.stopped === null) schedule();
      } finally {
        inFlight = false;
      }
    };
    timer = setTimeout(() => void tick(), POLL_BASE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // `poll` is read once per effect run: the loop keeps its own copy.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [polling, api, id, name]);

  if (load.status === "loading") {
    return (
      <main className="list-pane adapter-pane">
        <p className="status-page">Loading…</p>
      </main>
    );
  }
  if (load.status === "error" || answer === null) {
    return (
      <main className="list-pane adapter-pane">
        <button type="button" className="text-button link" onClick={onBack}>
          Back
        </button>
        <p role="alert">{load.status === "error" ? load.message : "The settings couldn't be read."}</p>
        <button type="button" onClick={() => void loadForm()}>
          Try again
        </button>
      </main>
    );
  }

  const locked = answer.status.state === "removing";
  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await f();
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const save = () =>
    run(async () => {
      update((s) => ({ ...s, notice: null, errors: {} }));
      const r = await saveSettings({ api, sealSecret, refreshInfo }, id, answer, page.values, page.secrets);
      if (mounted.current) update((s) => afterSave(s, r));
    });

  const act = (action: PlainAction) =>
    run(async () => {
      update((s) => ({ ...s, notice: null }));
      const body = action === "confirm_deletions" ? { count: answer.status.pending_deletions } : undefined;
      const r = await runAdapterAction(api, id, action, body, refreshInfo);
      if (!mounted.current) return;
      update((s) => afterAction(s, action, r));
      await reloadStatus();
      // A new enable or removal starts watching again.
      setPoll(pollStart);
    });

  const previewRemove = () =>
    run(async () => {
      update((s) => ({ ...s, notice: null }));
      const r = afterRemovePreview(await runAdapterAction(api, id, "remove"), name);
      if (!mounted.current) return;
      setRemove(r.flow);
      const notice = r.notice;
      if (notice) update((s) => ({ ...s, notice }));
      if (r.reload) await reloadStatus();
    });

  const confirmRemove = () =>
    run(async () => {
      if (remove === null) return;
      const r = afterRemoveConfirm(remove, await runAdapterAction(api, id, "remove", removeRequestBody(remove), refreshInfo), name);
      if (!mounted.current) return;
      setRemove(r.flow);
      update((s) => ({ ...s, notice: r.notice }));
      if (r.done) {
        await reloadStatus();
        setPoll(pollStart);
      }
    });

  return (
    <main className="list-pane adapter-pane">
      <header className="adapter-head">
        <button type="button" className="text-button link" onClick={onBack}>
          Back
        </button>
        <h1>{name}</h1>
      </header>
      <AdapterStatus answer={answer} name={name} today={today} timeZone={timeZone} notice={page.notice} onReload={() => void loadForm()} />
      <AdapterForm
        answer={answer}
        values={page.values}
        secrets={page.secrets}
        errors={page.errors}
        disabled={locked || working}
        onValue={(keys, v) => update((s) => edit(s, keys, v))}
        onRemoveRow={(keys) => update((s) => dropRow(s, keys))}
        onSecret={(field, text) => update((s) => editSecret(s, field, text))}
      />
      {!locked && (
        <button type="button" className="primary" disabled={working} onClick={() => void save()}>
          {working ? "Working…" : "Save"}
        </button>
      )}
      <AdapterActions
        answer={answer}
        name={name}
        busy={working}
        remove={remove}
        confirmedDeletions={page.confirmedDeletions}
        onAction={(a) => void act(a)}
        onRemovePreview={() => void previewRemove()}
        onTyped={(typed) => setRemove((cur) => (cur === null ? cur : { ...cur, typed }))}
        onRemove={() => void confirmRemove()}
      />
    </main>
  );
}
