// A made-up adapter for `pnpm run web:dev`, so the adapter settings screen has
// something to show: "Sample Tracker", with a settings form that uses every
// field type, a token that is only ever "set" or not, and the actions the real
// routes answer (docs/SYNC-API.md 5.8). The seal key is a throwaway P-256 key
// made at startup; nothing opens what the page seals to it. No data here is
// real.

import { createECDH } from "node:crypto";

export const FAKE_ADAPTER_ID = "sample";
const NAME = "Sample Tracker";

export interface FakeAnswer {
  status: number;
  body?: unknown;
}

const SCHEMA = {
  fields: [
    { id: "token", type: "secret", label: "API token", help: "Paste your API token. It is encrypted before it leaves this device." },
    { id: "token_expires", type: "date", label: "Token expires" },
    { id: "contact", type: "text", label: "Sign-in email" },
    { id: "poll_minutes", type: "number", label: "Check every (minutes)", min: 5, max: 1440, default: 5 },
    { id: "sync_done", type: "boolean", label: "Include completed items" },
    {
      id: "writes",
      type: "multi_choice",
      label: "Changes sent",
      help: "Choose Dry run first. You can pick fields after a dry run has finished.",
      default: "off",
      exclusive: [
        { value: "off", label: "None" },
        { value: "dry_run", label: "Dry run (record what would be sent)" },
      ],
      options: [
        { value: "title", label: "Title" },
        { value: "due", label: "Due date" },
      ],
    },
    { id: "personal", type: "group", label: "Personal items", fields: [{ id: "todos", type: "list_ref", label: "List" }] },
    {
      id: "teams",
      type: "group",
      repeat: true,
      label: "Teams",
      fields: [
        { id: "todos", type: "list_ref", label: "Items list" },
        {
          id: "milestones",
          type: "choice",
          label: "Milestones",
          default: "tasks",
          options: [
            { value: "tasks", label: "Tasks" },
            { value: "steps", label: "Steps" },
            { value: "off", label: "Don't sync" },
          ],
        },
      ],
    },
  ],
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function createFakeAdapter(listChoices: () => Array<{ sid: string; name: string }>) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const publicKey = ecdh.getPublicKey().toString("base64url");

  let rev = 1;
  let state = "off";
  let tokenSet = false;
  let values: Record<string, unknown> = {
    token_expires: null,
    contact: "",
    poll_minutes: 5,
    sync_done: false,
    writes: "off",
    personal: { todos: null },
    teams: { "0123456789abcdef01234567": { todos: null, milestones: "tasks" } },
  };

  const entry = () => ({ id: FAKE_ADAPTER_ID, name: NAME, icon: null, state, synced_fields: [] });

  function form(): FakeAnswer {
    const expires = typeof values.token_expires === "string" ? values.token_expires : null;
    return {
      status: 200,
      body: {
        schema: SCHEMA,
        values: { ...values, token: { set: tokenSet, expires } },
        public_key: state === "removing" ? null : publicKey,
        rev,
        list_choices: listChoices(),
        status: {
          state,
          writes: values.writes,
          dry_run_completed: false,
          token_expires: expires,
          last_pass: state === "active" ? { at: new Date().toISOString(), state: "active", stopped: null, errors: 0, blocked_lists: [] } : null,
          removal: null,
          role: "admin",
          pending_deletions: null,
          planned_writes: values.writes === "dry_run" ? [] : null,
        },
      },
    };
  }

  function save(body: unknown): FakeAnswer {
    if (!isObject(body) || !isObject(body.values)) return { status: 400, body: { error: "bad_settings" } };
    if (body.rev !== rev) return { status: 409, body: { error: "stale_settings" } };
    const poll = body.values.poll_minutes;
    if (typeof poll !== "number" || !Number.isInteger(poll) || poll < 5 || poll > 1440) {
      return { status: 422, body: { error: "invalid_settings", errors: [{ field: "poll_minutes", message: "Enter a whole number from 5 to 1440." }] } };
    }
    if (isObject(body.sealed_secrets) && body.sealed_secrets.token !== undefined) tokenSet = true;
    const { token: _echo, ...rest } = body.values;
    values = rest;
    rev += 1;
    return { status: 200, body: { rev } };
  }

  function act(action: string, body: unknown): FakeAnswer {
    switch (action) {
      case "enable":
        if (state !== "off" && state !== "error") return { status: 409, body: { error: "invalid_state", state } };
        state = "active";
        return { status: 200, body: { state: "enabling" } };
      case "pause":
        state = "paused";
        return { status: 200, body: { state } };
      case "resume":
        state = "active";
        return { status: 200, body: { state } };
      case "test_token":
        return tokenSet ? { status: 200, body: { ok: true, teams: 2 } } : { status: 422, body: { error: "token_missing" } };
      case "confirm_deletions":
        return { status: 409, body: { error: "invalid_state", state } };
      case "remove": {
        const preview = { tasks: 3, lists: 1 };
        if (!isObject(body) || !Object.hasOwn(body, "confirm")) return { status: 200, body: { preview } };
        if (body.confirm !== NAME) return { status: 422, body: { error: "confirmation_mismatch", preview } };
        if (body.server_only === true) {
          state = "off";
          tokenSet = false;
          rev += 1;
          return { status: 200, body: { removed: "server_only" } };
        }
        state = "off";
        tokenSet = false;
        rev += 1;
        return { status: 200, body: { state: "removing", preview } };
      }
      default:
        return { status: 404, body: { error: "not_found" } };
    }
  }

  return {
    /** `path` is after /bff/api/; null when it isn't an adapter route. */
    handle(method: string, path: string, body: unknown): FakeAnswer | null {
      if (method === "GET" && path === "adapters") return { status: 200, body: [entry()] };
      const m = /^adapters\/([^/]+)\/(settings|actions\/([^/]+))$/.exec(path);
      if (!m) return null;
      if (m[1] !== FAKE_ADAPTER_ID) return { status: 404, body: { error: "not_found" } };
      if (m[2] === "settings") return method === "GET" ? form() : method === "PUT" ? save(body) : null;
      return method === "POST" ? act(m[3], body) : null;
    },
  };
}
