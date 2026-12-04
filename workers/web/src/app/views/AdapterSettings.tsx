import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiFetch, Host } from "../host.ts";
import {
  type AdapterEntry,
  type FormRow,
  type ListRefValue,
  type SettingsAnswer,
  STATE_LABELS,
  formatWhen,
  formRows,
  removeAt,
  removeConfirmed,
  setAt,
  tokenWarning,
} from "../adapter-form.ts";
import { loadAdapters, loadSettings, refreshQuietly, runAdapterAction, saveSettings } from "../adapter-api.ts";
import { RouteLink } from "./RouteLink.tsx";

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

function Help({ text }: { text?: string }) {
  return text === undefined ? null : <span className="field-help">{text}</span>;
}

function FieldError({ text }: { text?: string }) {
  return text === undefined ? null : (
    <span className="field-error" role="alert">
      {text}
    </span>
  );
}

function ListRefInput({ row, p, error }: { row: Extract<FormRow, { kind: "list_ref" }>; p: FormProps; error?: string }) {
  const isNew = typeof row.value === "object" && row.value !== null;
  const selected = row.value === null ? "" : typeof row.value === "string" ? row.value : NEW_LIST;
  return (
    <label className="field">
      <span className="field-label">{row.label}</span>
      <select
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
      <Help text={row.help} />
      <FieldError text={error} />
    </label>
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

function Row({ row, p }: { row: FormRow; p: FormProps }) {
  const error = p.errors[row.path];
  switch (row.kind) {
    case "secret":
      return (
        <div className="field">
          <span className="field-label">{row.label}</span>
          <span className="secret-state">
            {row.set ? "Set" : "Not set"}
            {row.set && row.expires !== null ? `. Expires ${row.expires}` : ""}
          </span>
          {p.answer.public_key === null ? (
            <span className="field-help">This can't be changed while the adapter is being removed.</span>
          ) : (
            <input
              type="password"
              autoComplete="off"
              aria-label={row.set ? `Replace ${row.label}` : row.label}
              placeholder={row.set ? "Paste a new token to replace it" : "Paste the token"}
              disabled={p.disabled}
              onChange={(e) => p.onSecret(row.id, e.target.value)}
            />
          )}
          <Help text={row.help} />
          <FieldError text={error} />
        </div>
      );
    case "boolean":
      return (
        <label className="field field-inline">
          <input type="checkbox" checked={row.value} disabled={p.disabled} onChange={(e) => p.onValue(row.keys, e.target.checked)} />
          <span className="field-label">{row.label}</span>
          <Help text={row.help} />
          <FieldError text={error} />
        </label>
      );
    case "number":
      return (
        <label className="field">
          <span className="field-label">{row.label}</span>
          <input
            type="number"
            value={row.value ?? ""}
            min={row.min}
            max={row.max}
            disabled={p.disabled}
            onChange={(e) => p.onValue(row.keys, e.target.value === "" ? null : Number(e.target.value))}
          />
          <Help text={row.help} />
          <FieldError text={error} />
        </label>
      );
    case "date":
      return (
        <label className="field">
          <span className="field-label">{row.label}</span>
          <input type="date" value={row.value} disabled={p.disabled} onChange={(e) => p.onValue(row.keys, e.target.value === "" ? null : e.target.value)} />
          <Help text={row.help} />
          <FieldError text={error} />
        </label>
      );
    case "text":
      return (
        <label className="field">
          <span className="field-label">{row.label}</span>
          <input type="text" value={row.value} disabled={p.disabled} onChange={(e) => p.onValue(row.keys, e.target.value)} />
          <Help text={row.help} />
          <FieldError text={error} />
        </label>
      );
    case "list_ref":
      return <ListRefInput row={row} p={p} error={error} />;
    case "choice":
      return (
        <label className="field">
          <span className="field-label">{row.label}</span>
          <select value={row.value} disabled={p.disabled} onChange={(e) => p.onValue(row.keys, e.target.value)}>
            {row.options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          <Help text={row.help} />
          <FieldError text={error} />
        </label>
      );
    case "multi_choice": {
      const hasModes = row.exclusive.length > 0;
      const fieldsOn = row.mode === "fields";
      const toggle = (value: string, on: boolean) =>
        p.onValue(row.keys, on ? [...row.selected, value] : row.selected.filter((v) => v !== value));
      return (
        <fieldset className="field" disabled={p.disabled}>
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
              <input type="radio" name={row.path} value="fields" checked={fieldsOn} onChange={() => p.onValue(row.keys, row.selected)} />
              <span>Fields</span>
            </label>
          )}
          {(fieldsOn || !hasModes) &&
            row.options.map((o) => (
              <label key={o.value} className="field-inline">
                <input type="checkbox" checked={row.selected.includes(o.value)} onChange={(e) => toggle(o.value, e.target.checked)} />
                <span>{o.label}</span>
              </label>
            ))}
          <Help text={row.help} />
          <FieldError text={error} />
        </fieldset>
      );
    }
    case "group":
      return (
        <fieldset className="field-group">
          <legend>{row.label}</legend>
          <Help text={row.help} />
          <Rows rows={row.rows} p={p} />
        </fieldset>
      );
    case "repeat":
      return (
        <fieldset className="field-group">
          <legend>{row.label}</legend>
          <Help text={row.help} />
          {row.rows.map((r) => (
            <fieldset key={r.path} className="field-group field-row">
              <legend>{r.key}</legend>
              <Rows rows={r.rows} p={p} />
              <FieldError text={p.errors[r.path]} />
              {p.onRemoveRow && (
                <button type="button" className="text-button link" disabled={p.disabled} onClick={() => p.onRemoveRow?.(r.keys)}>
                  Remove {r.key}
                </button>
              )}
            </fieldset>
          ))}
          <AddRow label={row.label} disabled={p.disabled} onAdd={(key) => p.onValue([...row.keys, key], {})} />
          <FieldError text={error} />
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
      <FieldError text={p.errors[""]} />
    </div>
  );
}

// --- the status block ----------------------------------------------------------------

export type Notice = { kind: "stale" } | { kind: "message"; tone: "ok" | "error"; text: string };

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
      <p>
        {s.last_pass === null
          ? "Not synced yet."
          : `Last sync: ${formatWhen(s.last_pass.at, timeZone)}${s.last_pass.errors > 0 ? `, ${plural(s.last_pass.errors, "error", "errors")}` : ""}.`}
      </p>
      {s.last_pass?.stopped != null && <p>The last sync stopped early: {s.last_pass.stopped}.</p>}
      {s.role !== null && <p>Role: {s.role === "admin" ? "Admin" : "Member"}</p>}
      {blocked.length > 0 && (
        <div>
          <p>Lists not synced yet, because their links haven't all been read:</p>
          <ul>
            {blocked.map((name, i) => (
              <li key={i}>{name}</li>
            ))}
          </ul>
        </div>
      )}
      {warning !== null && <p className="field-error">{warning}</p>}
      {s.planned_writes !== null && (
        <div>
          <p>
            Dry run: {plural(s.planned_writes.length, "change", "changes")} planned.
            {s.dry_run_completed ? " The dry run has finished." : ""}
          </p>
          {s.planned_writes.length > 0 && (
            <ul>
              {s.planned_writes.slice(0, 20).map((w, i) => (
                <li key={i}>{`To-do ${w.todo}: ${w.fields.join(", ")} (${w.reason === "owner_deleted" ? "deleted in Potem" : "edited in Potem"})`}</li>
              ))}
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

export interface RemoveState {
  typed: string;
  /** What removal would delete; null when the adapter couldn't say. */
  preview: { tasks: number; lists: number } | null;
  /** The adapter didn't answer: only the server's copy can be removed. */
  unavailable: boolean;
}

export function AdapterActions({
  answer,
  name,
  busy,
  remove,
  onAction,
  onRemovePreview,
  onTyped,
  onRemove,
}: {
  answer: SettingsAnswer;
  name: string;
  busy: boolean;
  remove: RemoveState | null;
  onAction(action: "enable" | "pause" | "resume" | "test_token" | "confirm_deletions"): void;
  onRemovePreview(): void;
  onTyped(text: string): void;
  onRemove(): void;
}) {
  const s = answer.status;
  if (s.state === "removing") return null;
  const tokenSet = typeof answer.values.token === "object" && answer.values.token !== null && (answer.values.token as { set?: unknown }).set === true;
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
      {s.pending_deletions > 0 && (
        <div className="adapter-hold">
          <p>
            {plural(s.pending_deletions, "deletion is", "deletions are")} on hold until you confirm.
          </p>
          <button type="button" disabled={busy} onClick={() => onAction("confirm_deletions")}>
            Confirm deletions
          </button>
        </div>
      )}
      {remove === null ? (
        <button type="button" className="text-button link" disabled={busy} onClick={onRemovePreview}>
          Remove {name}…
        </button>
      ) : (
        <div className="adapter-remove">
          {remove.preview !== null ? (
            <p>
              Removing {name} deletes {plural(remove.preview.tasks, "task", "tasks")} and {plural(remove.preview.lists, "list", "lists")} it created.
            </p>
          ) : (
            <p>
              {name} isn't answering. You can remove it from the server only: its tasks and lists stay.
            </p>
          )}
          <label className="field">
            <span className="field-label">Type {name} to confirm</span>
            <input type="text" value={remove.typed} autoComplete="off" onChange={(e) => onTyped(e.target.value)} />
          </label>
          <button type="button" className="danger" disabled={busy || !removeConfirmed(remove.typed, name)} onClick={onRemove}>
            Remove {name}
          </button>
        </div>
      )}
    </section>
  );
}

// --- the page ------------------------------------------------------------------------

const POLL_MS = 10_000;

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
  const [load, setLoad] = useState<{ status: "loading" } | { status: "error"; message: string } | { status: "ready"; answer: SettingsAnswer }>({ status: "loading" });
  const [name, setName] = useState(id);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  const [working, setWorking] = useState(false);
  const [remove, setRemove] = useState<RemoveState | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // The adapter reports its synced fields after the save or action answered,
  // so the read made then can be early: read again when the page closes.
  const refreshRef = useRef(refreshInfo);
  refreshRef.current = refreshInfo;
  useEffect(() => () => void refreshQuietly(refreshRef.current), []);

  const adopt = useCallback((answer: SettingsAnswer) => {
    setLoad({ status: "ready", answer });
    setValues(answer.values);
    setSecrets({});
  }, []);

  const reload = useCallback(async () => {
    const r = await loadSettings(api, id);
    if (!mounted.current) return;
    if (r.ok) {
      adopt(r.answer);
      setErrors({});
    } else setLoad((cur) => (cur.status === "ready" ? cur : { status: "error", message: r.message }));
    return r;
  }, [api, id, adopt]);

  useEffect(() => {
    setLoad({ status: "loading" });
    setNotice(null);
    setRemove(null);
    void reload();
    void loadAdapters(api).then((r) => {
      if (!mounted.current || !r.ok) return;
      const entry = r.adapters.find((a) => a.id === id);
      if (entry) setName(entry.name);
    });
  }, [api, id, reload]);

  // While the adapter starts or removes itself, its status moves without the owner doing anything.
  const state = load.status === "ready" ? load.answer.status.state : null;
  useEffect(() => {
    if (state !== "enabling" && state !== "removing") return;
    const t = setInterval(() => void reload(), POLL_MS);
    return () => clearInterval(t);
  }, [state, reload]);

  if (load.status === "loading") return <main className="list-pane adapter-pane"><p className="status-page">Loading…</p></main>;
  if (load.status === "error") {
    return (
      <main className="list-pane adapter-pane">
        <button type="button" className="text-button link" onClick={onBack}>
          Back
        </button>
        <p role="alert">{load.message}</p>
        <button type="button" onClick={() => void reload()}>
          Try again
        </button>
      </main>
    );
  }

  const answer = load.answer;
  const locked = answer.status.state === "removing";
  const say = (tone: "ok" | "error", text: string) => setNotice({ kind: "message", tone, text });

  const save = async () => {
    setWorking(true);
    setNotice(null);
    setErrors({});
    try {
      const r = await saveSettings({ api, sealSecret, refreshInfo }, id, answer, values, secrets);
      if (!mounted.current) return;
      const o = r.outcome;
      if (r.answer) adopt(r.answer);
      if (o.kind === "saved") say("ok", "Saved.");
      else if (o.kind === "field_errors") {
        setErrors(o.errors);
        say("error", "Fix the marked fields and save again.");
      } else if (o.kind === "stale") setNotice({ kind: "stale" });
      else say("error", r.answer ? `${o.message} The settings below are what the adapter holds now.` : o.message);
    } finally {
      if (mounted.current) setWorking(false);
    }
  };

  const act = async (action: "enable" | "pause" | "resume" | "test_token" | "confirm_deletions") => {
    setWorking(true);
    setNotice(null);
    try {
      const body = action === "confirm_deletions" ? { count: answer.status.pending_deletions } : undefined;
      const r = await runAdapterAction(api, id, action, body, refreshInfo);
      if (!mounted.current) return;
      if (!r.ok) {
        // A refused count carries the current one.
        say("error", r.message);
      } else if (action === "test_token") {
        const teams = typeof (r.body as { teams?: unknown } | null)?.teams === "number" ? (r.body as { teams: number }).teams : null;
        say("ok", teams === null ? "The token works." : `The token works. ${plural(teams, "team", "teams")} found.`);
      } else {
        say("ok", ACTION_DONE[action]);
      }
      await reload();
    } finally {
      if (mounted.current) setWorking(false);
    }
  };

  const previewRemove = async () => {
    setWorking(true);
    setNotice(null);
    try {
      const r = await runAdapterAction(api, id, "remove");
      if (!mounted.current) return;
      const p = r.ok ? (r.body as { preview?: { tasks?: unknown; lists?: unknown } } | null)?.preview : undefined;
      if (r.ok && p && typeof p.tasks === "number" && typeof p.lists === "number") setRemove({ typed: "", preview: { tasks: p.tasks, lists: p.lists }, unavailable: false });
      else if (!r.ok && (r.reason === "unavailable" || r.reason === "bad_answer")) setRemove({ typed: "", preview: null, unavailable: true });
      else say("error", r.ok ? "The adapter sent an answer Potem couldn't read." : r.message);
    } finally {
      if (mounted.current) setWorking(false);
    }
  };

  const confirmRemove = async () => {
    if (remove === null) return;
    setWorking(true);
    try {
      const r = await runAdapterAction(api, id, "remove", { confirm: remove.typed }, refreshInfo);
      if (!mounted.current) return;
      if (!r.ok) {
        say("error", r.message);
      } else {
        const serverOnly = (r.body as { removed?: unknown } | null)?.removed === "server_only";
        say("ok", serverOnly ? `${name} was removed from the server. Its tasks and lists stay.` : `Removing ${name}. Its tasks and lists are being deleted.`);
        setRemove(null);
      }
      await reload();
    } finally {
      if (mounted.current) setWorking(false);
    }
  };

  return (
    <main className="list-pane adapter-pane">
      <header className="adapter-head">
        <button type="button" className="text-button link" onClick={onBack}>
          Back
        </button>
        <h1>{name}</h1>
      </header>
      <AdapterStatus answer={answer} name={name} today={today} timeZone={timeZone} notice={notice} onReload={() => void reload().then(() => setNotice(null))} />
      <AdapterForm
        answer={answer}
        values={values}
        secrets={secrets}
        errors={errors}
        disabled={locked || working}
        onValue={(keys, v) => setValues((cur) => setAt(cur, keys, v))}
        onRemoveRow={(keys) => setValues((cur) => removeAt(cur, keys))}
        onSecret={(field, text) => setSecrets((cur) => ({ ...cur, [field]: text }))}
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
        onAction={(a) => void act(a)}
        onRemovePreview={() => void previewRemove()}
        onTyped={(typed) => setRemove((cur) => (cur === null ? cur : { ...cur, typed }))}
        onRemove={() => void confirmRemove()}
      />
    </main>
  );
}

const ACTION_DONE: Record<"enable" | "pause" | "resume" | "test_token" | "confirm_deletions", string> = {
  enable: "Starting. The first sync runs shortly.",
  pause: "Paused.",
  resume: "Resumed.",
  test_token: "The token works.",
  confirm_deletions: "Confirmed. The deletions run at the next sync.",
};
