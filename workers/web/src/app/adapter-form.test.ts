import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { type ApiFetch, NetworkError } from "./host.ts";
import { type SettingsAnswer, codeText, fieldsLocked, formRows, parseSettingsAnswer, removeConfirmed, tokenWarning, writesMode } from "./adapter-form.ts";
import { failureOf, loadSettings, refreshQuietly, runAdapterAction, saveSettings } from "./adapter-api.ts";
import { adaptersOn } from "./loader.ts";
import { AdapterActions, AdapterForm, AdapterLinks, AdapterStatus } from "./views/AdapterSettings.tsx";

const SCHEMA = {
  fields: [
    { id: "token", type: "secret", label: "API token", help: "Paste it." },
    { id: "token_expires", type: "date", label: "Token expires" },
    { id: "contact", type: "text", label: "Contact" },
    { id: "poll_minutes", type: "number", label: "Check every (minutes)", min: 5, max: 1440 },
    { id: "verbose", type: "boolean", label: "Verbose" },
    {
      id: "writes",
      type: "multi_choice",
      label: "Changes sent",
      default: "off",
      exclusive: [
        { value: "off", label: "None" },
        { value: "dry_run", label: "Dry run" },
      ],
      options: [
        { value: "title", label: "Title" },
        { value: "due", label: "Due date" },
      ],
    },
    { id: "personal", type: "group", label: "Personal", fields: [{ id: "todos", type: "list_ref", label: "List" }] },
    {
      id: "teams",
      type: "group",
      repeat: true,
      label: "Teams",
      fields: [
        { id: "todos", type: "list_ref", label: "To-dos list" },
        {
          id: "milestones",
          type: "choice",
          label: "Milestones",
          default: "tasks",
          options: [
            { value: "tasks", label: "Tasks" },
            { value: "off", label: "Don't sync" },
          ],
        },
        { id: "tags", type: "multi_choice", label: "Tags", options: [{ value: "a", label: "Alpha" }, { value: "b", label: "Beta" }] },
      ],
    },
  ],
};

const LISTS = [
  { sid: "list-1", name: "Inbox" },
  { sid: "list-2", name: "Work" },
];

function answer(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: SCHEMA,
    values: {
      token: { set: true, expires: "2027-01-15" },
      token_expires: "2027-01-15",
      contact: "owner@example.com",
      poll_minutes: 5,
      verbose: false,
      writes: "off",
      personal: { todos: "list-1" },
      teams: { aaaaaaaaaaaaaaaaaaaaaaaa: { todos: "list-2", milestones: "tasks", tags: ["a"] } },
    },
    public_key: "PUBKEY",
    rev: 7,
    status: { state: "off", writes: "off", dry_run_completed: false, token_expires: "2027-01-15", last_pass: null, removal: null },
    list_choices: LISTS,
    ...over,
  };
}

const parsed = (over: Record<string, unknown> = {}): SettingsAnswer => {
  const a = parseSettingsAnswer(answer(over));
  if (a === null) throw new Error("answer didn't parse");
  return a;
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const noop = () => {};
const formProps = (a: SettingsAnswer, over: Record<string, unknown> = {}) => ({
  answer: a,
  values: a.values,
  secrets: {},
  errors: {},
  disabled: false,
  onValue: noop,
  onSecret: noop,
  ...over,
});
const renderForm = (a: SettingsAnswer, over: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(AdapterForm, formProps(a, over)));

describe("form model", () => {
  it("covers every field type", () => {
    const types = ["secret", "boolean", "number", "date", "text", "list_ref", "choice", "multi_choice"] as const;
    const schema = types.map((t) => ({
      id: `f_${t}`,
      type: t,
      label: t,
      ...(t === "choice" || t === "multi_choice" ? { options: [{ value: "x", label: "X" }] } : {}),
    }));
    const rows = formRows(schema, {}, []);
    expect(rows.map((r) => r.kind)).toEqual([...types]);
    // And the repeatable group, with a row per key.
    const group = formRows(
      [{ id: "teams", type: "group", repeat: true, label: "Teams", fields: [{ id: "n", type: "text", label: "N" }] }],
      { teams: { k1: { n: "a" }, k2: { n: "b" } } },
      [],
    );
    expect(group[0]).toMatchObject({ kind: "repeat", rows: [{ key: "k1" }, { key: "k2" }] });
  });

  it("renders every field type from the server's schema", () => {
    const html = renderForm(parsed());
    for (const text of ["API token", "Token expires", "Contact", "Check every (minutes)", "Verbose", "Changes sent", "Personal", "Teams", "Milestones", "Tags"]) {
      expect(html, text).toContain(text);
    }
    expect(html).toContain('type="number"');
    expect(html).toContain('type="date"');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('value="owner@example.com"');
  });

  it("shows a field error beside its field, by the field's path", () => {
    const html = renderForm(parsed(), { errors: { "teams.aaaaaaaaaaaaaaaaaaaaaaaa.todos": "Choose a list, or name a new one." } });
    expect(html).toContain("Choose a list, or name a new one.");
  });
});

describe("a repeat group with fixed rows", () => {
  const T1 = "aaaaaaaaaaaaaaaaaaaaaaa1";
  const T2 = "aaaaaaaaaaaaaaaaaaaaaaa2";
  const withRows = (rows: unknown, help?: string, teams: Record<string, unknown> = {}) => {
    const schema = structuredClone(SCHEMA) as { fields: Array<Record<string, unknown>> };
    const f = schema.fields.find((x) => x.id === "teams")!;
    f.rows = rows;
    if (help !== undefined) f.help = help;
    return parsed({ schema, values: { ...(answer().values as object), teams } });
  };

  it("shows one row per entry, in order, titled by its label, with no add or remove", () => {
    const html = renderForm(withRows([{ key: T2, label: "Sales" }, { key: T1, label: "Finance" }], undefined, { [T1]: { todos: "list-2" } }), { onRemoveRow: noop });
    expect(html.indexOf("Sales")).toBeGreaterThan(-1);
    expect(html.indexOf("Sales")).toBeLessThan(html.indexOf("Finance"));
    // Keys appear only in element ids, never as text.
    const text = html.replace(/<[^>]*>/g, " ");
    expect(text).not.toContain(T1);
    expect(text).not.toContain(T2);
    expect(html).not.toContain("Remove ");
    expect(html).not.toContain("Add ");
  });

  it("gives each row its key's path, so a row without a value edits its own key", () => {
    const rows = formRows(withRows([{ key: T1, label: "Finance" }]).schema.fields, withRows([{ key: T1, label: "Finance" }]).values, []);
    const teams = rows.find((r) => r.id === "teams");
    expect(teams).toMatchObject({ kind: "repeat", fixed: true, rows: [{ key: T1, label: "Finance", keys: ["teams", T1], path: `teams.${T1}` }] });
  });

  it("with no rows, shows the field's help", () => {
    const html = renderForm(withRows([], "Save Ninety token to show Teams"));
    expect(html).toContain("Save Ninety token to show Teams");
    expect(html).not.toContain("Add ");
  });

  it("ignores malformed rows", () => {
    const a = withRows([{ key: T1, label: "Finance" }, { key: 5 }, "x", { label: "no key" }]);
    const teams = formRows(a.schema.fields, a.values, []).find((r) => r.id === "teams");
    expect(teams).toMatchObject({ rows: [{ key: T1 }] });
    expect((teams as { rows: unknown[] }).rows).toHaveLength(1);
  });
});

describe("secret field", () => {
  it("shows set/expires, never a value", () => {
    const a = parsed({ values: { ...(answer().values as object), token: { set: true, expires: "2027-01-15", value: "hunter2-secret" } } });
    const html = renderForm(a);
    expect(html).toContain("Set");
    expect(html).toContain("Expires 2027-01-15");
    expect(html).not.toContain("hunter2-secret");
    // The input for a new value starts empty, and is controlled by what was typed.
    expect(html).toMatch(/<input[^>]*type="password"[^>]*value=""/);
    expect(renderForm(a, { secrets: { token: "typed-here" } })).toMatch(/<input[^>]*type="password"[^>]*value="typed-here"/);
  });

  it("says when no token is set", () => {
    const a = parsed({ values: { ...(answer().values as object), token: { set: false, expires: null } } });
    expect(renderForm(a)).toContain("Not set");
  });

  it("offers no secret input while public_key is null (the adapter is removing)", () => {
    const a = parsed({ public_key: null });
    expect(a.public_key).toBeNull();
    const html = renderForm(a);
    expect(html).not.toContain('type="password"');
    expect(html).toContain("can&#x27;t be changed while");
  });
});

describe("saving", () => {
  it("seals a typed token with the current settings rev, then refetches", async () => {
    const seal = vi.fn(async () => ({ v: 1 as const, epk: "e", nonce: "n", ct: "c" }));
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    const api: ApiFetch = async (path, init) => {
      calls.push({ path, method: init?.method ?? "GET", body: init?.body === undefined ? undefined : JSON.parse(init.body) });
      return init?.method === "PUT" ? json({ rev: 8 }) : json(answer({ rev: 8 }));
    };
    const a = parsed();
    const r = await saveSettings({ api, sealSecret: seal }, "ninety", a, a.values, { token: "pasted-token" });
    expect(seal).toHaveBeenCalledWith("PUBKEY", "ninety", "token", 7, "pasted-token");
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(["PUT adapters/ninety/settings", "GET adapters/ninety/settings"]);
    const put = calls[0].body as { rev: number; values: Record<string, unknown>; sealed_secrets: Record<string, unknown> };
    expect(put.rev).toBe(7);
    expect(put.sealed_secrets.token).toEqual({ v: 1, epk: "e", nonce: "n", ct: "c" });
    // No secret travels in values, sealed or not.
    expect(put.values).not.toHaveProperty("token");
    expect(JSON.stringify(calls[0].body)).not.toContain("pasted-token");
    expect(r.outcome).toEqual({ kind: "saved" });
    expect(r.answer?.rev).toBe(8);
  });

  it("seals nothing when no token was typed", async () => {
    const seal = vi.fn();
    const api: ApiFetch = async (_p, init) => (init?.method === "PUT" ? json({ rev: 8 }) : json(answer({ rev: 8 })));
    const a = parsed();
    await saveSettings({ api, sealSecret: seal }, "ninety", a, a.values, {});
    expect(seal).not.toHaveBeenCalled();
  });

  it("maps a 422 to inline field errors", async () => {
    const api: ApiFetch = async () => json({ error: "invalid_settings", errors: [{ field: "teams.x.todos", message: "Choose a list, or name a new one." }, { field: "token", message: "Ninety refused this token." }] }, 422);
    const a = parsed();
    const r = await saveSettings({ api, sealSecret: vi.fn() }, "ninety", a, a.values, {});
    expect(r.outcome).toEqual({ kind: "field_errors", errors: { "teams.x.todos": "Choose a list, or name a new one.", token: "Ninety refused this token." } });
  });

  it("asks to reload on stale_settings", async () => {
    const api: ApiFetch = async () => json({ error: "stale_settings" }, 409);
    const a = parsed();
    const r = await saveSettings({ api, sealSecret: vi.fn() }, "ninety", a, a.values, {});
    expect(r.outcome).toEqual({ kind: "stale" });
    expect(r.answer).toBeNull();
    const html = renderToStaticMarkup(createElement(AdapterStatus, { answer: a, name: "Ninety", today: "2026-12-03", timeZone: "UTC", notice: { kind: "stale" }, onReload: noop }));
    expect(html).toContain("Reload");
    expect(html).toContain("changed");
  });

  it("says the adapter is busy on a 409 busy, and does not refetch", async () => {
    const paths: string[] = [];
    const api: ApiFetch = async (path) => (paths.push(path), json({ error: "busy", retry: true }, 409));
    const a = parsed();
    const r = await saveSettings({ api, sealSecret: vi.fn() }, "ninety", a, a.values, {});
    expect(r.outcome).toMatchObject({ kind: "failed", reason: "busy" });
    expect((r.outcome as { message: string }).message).toMatch(/busy.*try again/i);
    expect(paths).toHaveLength(1);
  });

  it("refetches after a 503, since the save may have landed", async () => {
    const methods: string[] = [];
    const api: ApiFetch = async (_p, init) => {
      methods.push(init?.method ?? "GET");
      return init?.method === "PUT" ? json({ error: "adapter_unavailable", retry: true }, 503) : json(answer());
    };
    const a = parsed();
    const r = await saveSettings({ api, sealSecret: vi.fn() }, "ninety", a, a.values, {});
    expect(methods).toEqual(["PUT", "GET"]);
    expect(r.outcome).toMatchObject({ kind: "failed", reason: "unavailable" });
    expect(r.answer).not.toBeNull();
  });

  it("a 502 or 503 without an adapter code is the edge's: no read-back that would drop the edits", async () => {
    for (const [status, body] of [[503, { error: "service_unavailable" }], [502, null], [503, null]] as const) {
      const methods: string[] = [];
      const api: ApiFetch = async (_p, init) => {
        methods.push(init?.method ?? "GET");
        return body === null ? new Response("<html>bad gateway</html>", { status }) : json(body, status);
      };
      const a = parsed();
      const r = await saveSettings({ api, sealSecret: vi.fn() }, "ninety", a, a.values, {});
      expect(methods).toEqual(["PUT"]);
      expect(r.outcome).toMatchObject({ kind: "failed", reason: "other" });
      expect(r.answer).toBeNull();
    }
  });

  it("words a forget_pending refusal", () => {
    const f = failureOf(409, { error: "invalid_state", reason: "forget_pending", state: "error" });
    expect(f).toMatchObject({ reason: "invalid_state" });
    expect(f.message).toMatch(/account change/);
  });

  it("classifies a failure by the adapter's code, not the status", () => {
    expect(failureOf(503, { error: "adapter_unavailable", retry: true })).toMatchObject({ reason: "unavailable" });
    expect(failureOf(502, { error: "adapter_bad_response" })).toMatchObject({ reason: "bad_answer" });
    expect(failureOf(503, null)).toMatchObject({ reason: "other" });
    expect(failureOf(502, { error: "something_else" })).toMatchObject({ reason: "other" });
    // Whatever status carries an adapter code, the code decides.
    expect(failureOf(500, { error: "adapter_unavailable" })).toMatchObject({ reason: "unavailable" });
  });

  it("reports a lost connection without throwing", async () => {
    const api: ApiFetch = async () => {
      throw new NetworkError("down");
    };
    const a = parsed();
    const r = await saveSettings({ api, sealSecret: vi.fn() }, "ninety", a, a.values, {});
    expect(r.outcome).toMatchObject({ kind: "failed", reason: "network" });
  });

  it("refuses a typed token when there is no public key", async () => {
    const api = vi.fn();
    const a = parsed({ public_key: null });
    const r = await saveSettings({ api, sealSecret: vi.fn() }, "ninety", a, a.values, { token: "x" });
    expect(r.outcome).toMatchObject({ kind: "failed" });
    expect(api).not.toHaveBeenCalled();
  });
});

describe("loading", () => {
  it("accepts public_key: null", async () => {
    const api: ApiFetch = async () => json(answer({ public_key: null }));
    const r = await loadSettings(api, "ninety");
    expect(r).toMatchObject({ ok: true });
    expect(r.ok && r.answer.public_key).toBeNull();
  });

  it("rejects an answer with no schema or rev", () => {
    expect(parseSettingsAnswer({ values: {} })).toBeNull();
    expect(parseSettingsAnswer(answer({ rev: "x" }))).toBeNull();
  });
});

describe("list_ref", () => {
  it("offers the server's list choices, None and New list…", () => {
    const html = renderForm(parsed());
    expect(html).toContain(">Inbox</option>");
    expect(html).toContain(">Work</option>");
    expect(html).toContain(">None</option>");
    expect(html).toContain("New list…");
  });

  it("shows a name input for a pending new list, and keeps an unknown sid selectable", () => {
    const a = parsed({ values: { ...(answer().values as object), personal: { todos: { new: "Fresh" } }, teams: {} } });
    const html = renderForm(a);
    expect(html).toContain('value="Fresh"');
    const gone = parsed({ values: { ...(answer().values as object), personal: { todos: "list-gone" }, teams: {} } });
    expect(renderForm(gone)).toContain("list-gone");
  });
});

describe("writes", () => {
  it("offers off, dry run and fields, defaulting to off", () => {
    const a = parsed({ values: { ...(answer().values as object), writes: undefined } });
    const rows = formRows(a.schema.fields, a.values, a.list_choices);
    const writes = rows.find((r) => r.kind === "multi_choice" && r.id === "writes");
    expect(writes).toMatchObject({ kind: "multi_choice", mode: "off", exclusive: [{ value: "off" }, { value: "dry_run" }] });
    expect(writesMode("off")).toBe("off");
    expect(writesMode("dry_run")).toBe("dry_run");
    expect(writesMode(["title"])).toBe("fields");
    const html = renderForm(a);
    expect(html).toContain("None");
    expect(html).toContain("Dry run");
    expect(html).toContain("Fields");
    expect(html).toMatch(/<input type="radio" name="writes" checked="" value="off"\/>/);
    expect(html).not.toMatch(/checked="" value="dry_run"/);
  });

  it("lists the fields to pick once Fields is chosen", () => {
    const a = parsed({ values: { ...(answer().values as object), writes: ["title"] } });
    const html = renderForm(a);
    expect(html).toContain("Due date");
    expect(html).toContain("Title");
  });
});

describe("actions", () => {
  const status = (over: Record<string, unknown> = {}) => parsed({ status: { ...(answer().status as object), ...over } });

  it("remove needs the adapter's name typed exactly", () => {
    expect(removeConfirmed("Ninety", "Ninety")).toBe(true);
    expect(removeConfirmed("ninety", "Ninety")).toBe(false);
    expect(removeConfirmed("Ninety ", "Ninety")).toBe(false);
    expect(removeConfirmed("", "")).toBe(false);
    const props = { answer: status({ state: "active" }), name: "Ninety", busy: false, onAction: noop, onRemovePreview: noop, onRemove: noop };
    const closed = renderToStaticMarkup(createElement(AdapterActions, { ...props, remove: { step: "preview", typed: "nin", preview: { tasks: 12, lists: 2 } }, confirmedDeletions: null, onTyped: noop }));
    expect(closed).toContain("12");
    expect(closed).toMatch(/disabled=""[^>]*>Remove Ninety/);
    const open = renderToStaticMarkup(createElement(AdapterActions, { ...props, remove: { step: "preview", typed: "Ninety", preview: { tasks: 12, lists: 2 } }, confirmedDeletions: null, onTyped: noop }));
    expect(open).not.toMatch(/disabled=""[^>]*>Remove Ninety/);
  });

  it("confirm_deletions shows the pending count", () => {
    const html = renderToStaticMarkup(
      createElement(AdapterActions, { answer: status({ state: "error", pending_deletions: 9 }), name: "Ninety", busy: false, onAction: noop, onRemovePreview: noop, onRemove: noop, remove: null, confirmedDeletions: null, onTyped: noop }),
    );
    expect(html).toContain("9");
    expect(html).toContain("Confirm deletions");
  });

  it("sends confirm_deletions with the count, and an enable with no body", async () => {
    const seen: Array<{ path: string; body?: string }> = [];
    const api: ApiFetch = async (path, init) => (seen.push({ path, body: init?.body }), json({ state: "active" }));
    await runAdapterAction(api, "ninety", "confirm_deletions", { count: 9 });
    await runAdapterAction(api, "ninety", "enable");
    expect(seen).toEqual([
      { path: "adapters/ninety/actions/confirm_deletions", body: '{"count":9}' },
      { path: "adapters/ninety/actions/enable", body: undefined },
    ]);
  });

  it("explains a busy answer to an action", async () => {
    const api: ApiFetch = async () => json({ error: "busy", retry: true }, 409);
    const r = await runAdapterAction(api, "ninety", "enable");
    expect(r).toMatchObject({ ok: false, reason: "busy" });
    expect(!r.ok && r.message).toMatch(/busy.*try again/i);
  });
});

describe("status block", () => {
  it("shows last sync, role, blocked lists by name, planned writes and held deletions", () => {
    const a = parsed({
      status: {
        state: "active",
        writes: "dry_run",
        dry_run_completed: true,
        token_expires: "2026-12-10",
        last_pass: { at: "2026-12-03T14:30:00.000Z", state: "active", stopped: null, errors: 2, blocked_lists: ["list-2", "list-unknown"] },
        removal: null,
        role: "admin",
        pending_deletions: null,
        planned_writes: [
          { todo: "t-1", fields: ["title", "completed"], reason: "owner_edit", at: "2026-12-03T14:00:00.000Z" },
          { todo: "t-2", fields: ["archived"], reason: "owner_deleted", at: "2026-12-03T14:01:00.000Z" },
        ],
      },
    });
    const html = renderToStaticMarkup(createElement(AdapterStatus, { answer: a, name: "Ninety", today: "2026-12-03", timeZone: "UTC", notice: null, onReload: noop }));
    expect(html).toContain("2026-12-03 14:30");
    expect(html).toContain("2 errors");
    expect(html).toContain("Role: Admin");
    // A list the server knows shows its name, one it doesn't shows its id; no reason is made up.
    expect(html).toContain("<li>Work</li>");
    expect(html).toContain("<li>list-unknown</li>");
    expect(html).toContain("2 changes");
    expect(html).toContain("To-do t-1: title, completed (edited in Potem)");
    expect(html).toContain("To-do t-2: archived (deleted in Potem)");
    expect(html).toContain("expires in 7 days");
  });

  it("parses the adapter's status exactly as the Ninety adapter reports it", () => {
    const s = parsed({
      status: {
        state: "error",
        writes: "off",
        dry_run_completed: false,
        token_expires: null,
        last_pass: { at: "2026-12-03T14:30:00.000Z", state: "error", stopped: "deletions_held", errors: 1, blocked_lists: [] },
        removal: null,
        role: "member",
        pending_deletions: 4,
        planned_writes: null,
      },
    }).status;
    expect(s).toMatchObject({ role: "member", pending_deletions: 4, planned_writes: null, last_pass: { blocked_lists: [], stopped: "deletions_held" } });
    // null from the adapter reads as none held, role unknown, and an old last_pass has no blocked lists.
    expect(parsed({ status: { state: "error", secrets_unreadable: true } }).status.secrets_unreadable).toBe(true);
    expect(parsed({ status: { state: "error" } }).status.secrets_unreadable).toBe(false);
    expect(parsed({ status: { state: "enabling", budget_too_small: true } }).status.budget_too_small).toBe(true);
    expect(parsed({ status: { state: "enabling" } }).status.budget_too_small).toBe(false);
    const old = parsed({ status: { state: "active", role: null, pending_deletions: null, last_pass: { at: "2026-12-03T14:30:00.000Z", state: "active", stopped: null, errors: 0 } } }).status;
    expect(old).toMatchObject({ role: null, pending_deletions: 0, last_pass: { blocked_lists: [] } });
  });

  it("reads token_needed and says what to do", () => {
    expect(parsed({ status: { state: "active", token_needed: "expired" } }).status.token_needed).toBe("expired");
    expect(parsed({ status: { state: "active", token_needed: "other" } }).status.token_needed).toBeNull();
    const show = (t: string) =>
      renderToStaticMarkup(createElement(AdapterStatus, { answer: parsed({ status: { state: "active", token_needed: t } }), name: "Ninety", today: "2026-12-03", timeZone: "UTC", notice: null, onReload: noop }));
    expect(show("expired")).toContain("The Ninety token expired. Paste a new token with its expiry date and save.");
    expect(show("refused")).toContain("Ninety refused the token. Test it, or paste a new token and save.");
  });

  it("omits what the status doesn't report", () => {
    const html = renderToStaticMarkup(createElement(AdapterStatus, { answer: parsed(), name: "Ninety", today: "2026-12-03", timeZone: "UTC", notice: null, onReload: noop }));
    expect(html).not.toContain("Role");
    expect(html).not.toContain("not synced yet,");
    expect(html).toContain("Not synced yet");
  });

  it("warns about a token that has expired or expires within 14 days", () => {
    expect(tokenWarning("2026-12-10", "2026-12-03")).toBe("The token expires in 7 days. Paste a new one before then.");
    expect(tokenWarning("2026-12-03", "2026-12-03")).toBe("The token expires today. Paste a new one.");
    expect(tokenWarning("2026-12-01", "2026-12-03")).toBe("The token expired on 2026-12-01. Paste a new one.");
    expect(tokenWarning("2027-03-01", "2026-12-03")).toBeNull();
    expect(tokenWarning(null, "2026-12-03")).toBeNull();
  });
});

describe("entry point", () => {
  it("is hidden unless capabilities.adapters is true", () => {
    const info = (capabilities: Record<string, unknown>) => ({ serverId: "s", timezone: "UTC", capabilities, adapters: [] });
    expect(adaptersOn(info({ adapters: true }))).toBe(true);
    expect(adaptersOn(info({ adapters: false }))).toBe(false);
    expect(adaptersOn(info({}))).toBe(false);
    expect(adaptersOn(info({ adapters: "yes" }))).toBe(false);
    expect(adaptersOn(null)).toBe(false);
  });

  it("links each adapter to its settings page", () => {
    const html = renderToStaticMarkup(createElement(AdapterLinks, { adapters: [{ id: "ninety", name: "Ninety" }], current: null }));
    expect(html).toContain('href="/settings/adapters/ninety"');
    expect(html).toContain("Ninety");
    expect(renderToStaticMarkup(createElement(AdapterLinks, { adapters: [], current: null }))).toBe("");
  });
});

describe("loadSettings", () => {
  it("answers the list choices the server added", async () => {
    const r = await loadSettings(async () => json(answer()), "ninety");
    expect(r.ok && r.answer.list_choices).toEqual(LISTS);
  });
});

describe("refreshing the server info", () => {
  it("refreshes after a save that went through, not after one that was refused", async () => {
    const refresh = vi.fn(async () => {});
    const a = parsed();
    const ok: ApiFetch = async (_p, init) => (init?.method === "PUT" ? json({ rev: 8 }) : json(answer({ rev: 8 })));
    await saveSettings({ api: ok, sealSecret: vi.fn(), refreshInfo: refresh }, "ninety", a, a.values, {});
    expect(refresh).toHaveBeenCalledTimes(1);
    const stale: ApiFetch = async () => json({ error: "stale_settings" }, 409);
    await saveSettings({ api: stale, sealSecret: vi.fn(), refreshInfo: refresh }, "ninety", a, a.values, {});
    const invalid: ApiFetch = async () => json({ error: "invalid_settings", errors: [] }, 422);
    await saveSettings({ api: invalid, sealSecret: vi.fn(), refreshInfo: refresh }, "ninety", a, a.values, {});
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes after an action that went through, not after a refused one", async () => {
    const refresh = vi.fn(async () => {});
    await runAdapterAction(async () => json({ state: "enabling" }), "ninety", "enable", undefined, refresh);
    expect(refresh).toHaveBeenCalledTimes(1);
    await runAdapterAction(async () => json({ error: "busy" }, 409), "ninety", "enable", undefined, refresh);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("never lets a failed refresh undo or hide the save", async () => {
    const a = parsed();
    const api: ApiFetch = async (_p, init) => (init?.method === "PUT" ? json({ rev: 8 }) : json(answer({ rev: 8 })));
    const r = await saveSettings({ api, sealSecret: vi.fn(), refreshInfo: async () => Promise.reject(new Error("offline")) }, "ninety", a, a.values, {});
    expect(r.outcome).toEqual({ kind: "saved" });
    await expect(refreshQuietly(async () => Promise.reject(new Error("x")))).resolves.toBeUndefined();
    await expect(refreshQuietly(undefined)).resolves.toBeUndefined();
  });
});

describe("accessibility", () => {
  it("ties an error to its input, and a secret's label to its input", () => {
    const html = renderForm(parsed(), { errors: { contact: "Enter an email address.", token: "Ninety refused this token." } });
    expect(html).toMatch(/<input id="af-contact"[^>]*aria-describedby="af-contact-error"[^>]*aria-invalid="true"/);
    expect(html).toContain('<span id="af-contact-error" class="field-error" role="alert">Enter an email address.</span>');
    expect(html).toContain('<label for="af-token" class="field-label">API token</label>');
    expect(html).toMatch(/<input id="af-token"[^>]*aria-describedby="af-token-help af-token-error"/);
  });

  it("keeps help text out of the label", () => {
    const html = renderForm(parsed());
    expect(html).not.toMatch(/<label[^>]*>[^<]*<span class="field-help"/);
    expect(html).toContain('<span id="af-token-help" class="field-help">Paste it.</span>');
  });
});

describe("writes lock", () => {
  const withWrites = (writes: unknown, done: boolean) =>
    parsed({ values: { ...(answer().values as object), writes }, status: { ...(answer().status as object), writes, dry_run_completed: done } });

  it("disables choosing fields until a dry run has finished, with a hint", () => {
    const html = renderForm(withWrites("dry_run", false));
    expect(html).toMatch(/<input type="radio" disabled="" name="writes" value="fields"/);
    expect(html).toContain("Run a dry run and let it finish before choosing fields.");
  });

  it("unlocks after the dry run, and for a saved field list", () => {
    expect(renderForm(withWrites("dry_run", true))).not.toContain("before choosing fields");
    const listed = renderForm(withWrites(["title"], false));
    expect(listed).not.toContain("before choosing fields");
    expect(listed).not.toMatch(/type="checkbox"[^>]*disabled/);
  });

  it("locks the field checkboxes in the same case", () => {
    expect(fieldsLocked({ dry_run_completed: false, writes: "off" })).toBe(true);
    expect(fieldsLocked({ dry_run_completed: true, writes: "dry_run" })).toBe(false);
    expect(fieldsLocked({ dry_run_completed: false, writes: ["due"] })).toBe(false);
  });
});

describe("codes", () => {
  it("maps the adapter's stopped reasons to one sentence that says what to do", () => {
    for (const code of ["deletions_held", "credential_revoked", "token_refused", "identity_unknown", "identity_mismatch", "exception"]) {
      expect(codeText(code), code).toMatch(/\.$/);
    }
    expect(codeText("deletions_held")).toContain("Confirm deletions");
    expect(codeText("something_new")).toBeNull();
    expect(codeText("constructor")).toBeNull();
  });

  it("shows a known stopped reason as text and an unknown one raw", () => {
    const view = (stopped: string) =>
      renderToStaticMarkup(
        createElement(AdapterStatus, {
          answer: parsed({ status: { ...(answer().status as object), last_pass: { at: "2026-12-03T14:30:00.000Z", state: "error", stopped, errors: 0, blocked_lists: [] } } }),
          name: "Ninety",
          today: "2026-12-03",
          timeZone: "UTC",
          notice: null,
          onReload: noop,
        }),
      );
    expect(view("token_refused")).toContain("Paste a new token and save.");
    expect(view("brand_new_code")).toContain("The last sync stopped: brand_new_code.");
  });

  it("maps action error codes, and shows an unknown one raw", async () => {
    const r1 = await runAdapterAction(async () => json({ error: "identity_mismatch" }, 422), "ninety", "test_token");
    expect(!r1.ok && r1.message).toContain("another user");
    const r2 = await runAdapterAction(async () => json({ error: "ninety_rate_limited" }, 422), "ninety", "test_token");
    expect(!r2.ok && r2.message).toBe("The request didn't go through (ninety_rate_limited).");
  });
});

describe("the dry run list", () => {
  it("shows the newest 20 and counts the rest", () => {
    const planned = Array.from({ length: 25 }, (_, i) => ({ todo: `t-${i + 1}`, fields: ["title"], reason: "owner_edit", at: "2026-12-03T14:00:00.000Z" }));
    const html = renderToStaticMarkup(
      createElement(AdapterStatus, {
        answer: parsed({ status: { ...(answer().status as object), writes: "dry_run", planned_writes: planned } }),
        name: "Ninety",
        today: "2026-12-03",
        timeZone: "UTC",
        notice: null,
        onReload: noop,
      }),
    );
    expect(html).toContain("25 changes");
    expect(html).toContain("To-do t-25:");
    expect(html).toContain("To-do t-6:");
    expect(html).not.toContain("To-do t-5:");
    expect(html).toContain("and 5 more");
    expect(html.indexOf("To-do t-25:")).toBeLessThan(html.indexOf("To-do t-24:"));
  });
});

describe("held deletions", () => {
  it("hides Confirm deletions after it was confirmed, and says so", () => {
    const a = parsed({ status: { ...(answer().status as object), state: "error", pending_deletions: 9 } });
    const props = { answer: a, name: "Ninety", busy: false, onAction: noop, onRemovePreview: noop, onRemove: noop, remove: null, onTyped: noop };
    const waiting = renderToStaticMarkup(createElement(AdapterActions, { ...props, confirmedDeletions: 9 }));
    expect(waiting).not.toContain("Confirm deletions");
    expect(waiting).toContain("Confirmed; deletions run at the next sync.");
    expect(renderToStaticMarkup(createElement(AdapterActions, { ...props, confirmedDeletions: 4 }))).toContain("Confirm deletions");
  });
});

describe("server-only removal", () => {
  it("is labelled as removing from the server alone", () => {
    const a = parsed();
    const html = renderToStaticMarkup(
      createElement(AdapterActions, { answer: a, name: "Ninety", busy: false, onAction: noop, onRemovePreview: noop, onRemove: noop, onTyped: noop, confirmedDeletions: null, remove: { step: "server_only", typed: "Ninety" } }),
    );
    expect(html).toContain("Remove Ninety from the server only");
    expect(html).toContain("its tasks and lists stay");
  });
});
