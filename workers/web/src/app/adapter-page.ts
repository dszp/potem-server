// The adapter settings page's state, as pure functions: what a load, a save,
// an action, a poll and the remove flow each do to what the owner sees and has
// typed. The component only holds the state and wires events to these, so the
// rules that lose or keep the owner's edits are tested in node.
//
// The rule: the form the owner is editing is replaced only by a first load, a
// successful save, an owner-chosen reload, or the read-back after a 503 (the
// scope may have moved). Everything else (a poll, an action's refresh) updates
// the status block and the public key only. A typed secret is never dropped by
// anything but a successful save.

import type { ActionResult, SaveOutcome } from "./adapter-api.ts";
import { type SettingsAnswer, removeAt, setAt } from "./adapter-form.ts";

export type Notice = { kind: "stale" } | { kind: "message"; tone: "ok" | "error"; text: string };

const say = (tone: "ok" | "error", text: string): Notice => ({ kind: "message", tone, text });

export interface PageState {
  /** The last full answer the form was built from; its status and key are kept current. */
  answer: SettingsAnswer | null;
  values: Record<string, unknown>;
  /** Typed secrets by field id. */
  secrets: Record<string, string>;
  errors: Record<string, string>;
  notice: Notice | null;
  /** The held-deletion count the owner confirmed; the button stays hidden while it is unchanged. */
  confirmedDeletions: number | null;
}

export const emptyPage: PageState = { answer: null, values: {}, secrets: {}, errors: {}, notice: null, confirmedDeletions: null };

const keepConfirmed = (s: PageState, answer: SettingsAnswer): number | null =>
  s.confirmedDeletions !== null && answer.status.pending_deletions === s.confirmedDeletions ? s.confirmedDeletions : null;

/** The whole answer becomes the form; typed secrets and errors are cleared. */
export function adoptAnswer(s: PageState, answer: SettingsAnswer): PageState {
  return { ...s, answer, values: answer.values, secrets: {}, errors: {}, confirmedDeletions: keepConfirmed(s, answer) };
}

/** Only the status and the public key follow the answer; the form, its rev and what was typed stay. */
export function refreshStatus(s: PageState, answer: SettingsAnswer): PageState {
  if (s.answer === null) return adoptAnswer(s, answer);
  return { ...s, answer: { ...s.answer, status: answer.status, public_key: answer.public_key }, confirmedDeletions: keepConfirmed(s, answer) };
}

export const edit = (s: PageState, keys: string[], value: unknown): PageState => ({ ...s, values: setAt(s.values, keys, value) });
export const dropRow = (s: PageState, keys: string[]): PageState => ({ ...s, values: removeAt(s.values, keys) });
export const editSecret = (s: PageState, field: string, text: string): PageState => ({ ...s, secrets: { ...s.secrets, [field]: text } });

export function afterSave(s: PageState, r: { outcome: SaveOutcome; answer: SettingsAnswer | null }): PageState {
  const o = r.outcome;
  switch (o.kind) {
    case "saved":
      return r.answer ? { ...adoptAnswer(s, r.answer), notice: say("ok", "Saved.") } : { ...s, secrets: {}, errors: {}, notice: say("ok", "Saved.") };
    case "field_errors":
      return { ...s, errors: o.errors, notice: say("error", "Fix the marked fields and save again.") };
    case "stale":
      return { ...s, notice: { kind: "stale" } };
    case "failed": {
      const text = r.answer ? `${o.message} The settings below are what the adapter holds now.` : o.message;
      // A 503's read-back replaces the form (the saved scope may have moved) but not the typed token.
      return r.answer ? { ...adoptAnswer(s, r.answer), secrets: s.secrets, notice: say("error", text) } : { ...s, notice: say("error", text) };
    }
  }
}

export type PlainAction = "enable" | "pause" | "resume" | "test_token" | "confirm_deletions";

const ACTION_DONE: Record<PlainAction, string> = {
  enable: "Starting. The first sync runs shortly.",
  pause: "Paused.",
  resume: "Resumed.",
  test_token: "The token works.",
  confirm_deletions: "Confirmed; deletions run at the next sync.",
};

export function afterAction(s: PageState, action: PlainAction, r: ActionResult): PageState {
  if (!r.ok) return { ...s, notice: say("error", r.message) };
  if (action === "test_token") {
    const teams = (r.body as { teams?: unknown } | null)?.teams;
    return { ...s, notice: say("ok", typeof teams === "number" ? `The token works. ${teams} ${teams === 1 ? "team" : "teams"} found.` : ACTION_DONE.test_token) };
  }
  const confirmed = action === "confirm_deletions" ? (s.answer?.status.pending_deletions ?? null) : s.confirmedDeletions;
  return { ...s, confirmedDeletions: confirmed === 0 ? null : confirmed, notice: say("ok", ACTION_DONE[action]) };
}

// --- polling ----------------------------------------------------------------------

export const POLL_BASE_MS = 10_000;
export const POLL_MAX_MS = 80_000;
export const POLL_GIVE_UP = 5;

export interface PollState {
  failures: number;
  stopped: null | "settled" | "removed" | "unreadable";
}

export const pollStart: PollState = { failures: 0, stopped: null };

/** The states in which the status moves without the owner doing anything. */
export const isBusyState = (state: string | null): boolean => state === "enabling" || state === "removing";

/** The wait before the next read: 10 s, doubling with each failure in a row, to 80 s. */
export const pollDelayMs = (failures: number): number => Math.min(POLL_MAX_MS, POLL_BASE_MS * 2 ** failures);

/** A tick runs only when nothing else is in flight; otherwise it waits for the next. */
export const tickReady = (pollInFlight: boolean, ownerRequestInFlight: boolean): boolean => !pollInFlight && !ownerRequestInFlight;

export type PollResult = { kind: "ok"; answer: SettingsAnswer } | { kind: "gone" } | { kind: "error" };

/** What a poll's read means: the next poll state, the answer to take the status from, and a notice. */
export function afterPoll(
  ps: PollState,
  prevState: string,
  r: PollResult,
  name: string,
): { poll: PollState; refresh: SettingsAnswer | null; notice: Notice | null } {
  const removed = say("ok", `${name} was removed.`);
  if (r.kind === "gone") return { poll: { failures: 0, stopped: "removed" }, refresh: null, notice: removed };
  if (r.kind === "error") {
    const failures = ps.failures + 1;
    if (failures >= POLL_GIVE_UP) {
      return { poll: { failures, stopped: "unreadable" }, refresh: null, notice: say("error", "The settings couldn't be read. Reload the page to check again.") };
    }
    return { poll: { failures, stopped: null }, refresh: null, notice: null };
  }
  const state = r.answer.status.state;
  if (isBusyState(state)) return { poll: { failures: 0, stopped: null }, refresh: r.answer, notice: null };
  if (prevState === "removing" && state === "off") return { poll: { failures: 0, stopped: "removed" }, refresh: r.answer, notice: removed };
  return { poll: { failures: 0, stopped: "settled" }, refresh: r.answer, notice: null };
}

// --- the remove flow ----------------------------------------------------------------

export type RemoveFlow =
  /** The adapter answered the preview: removal deletes what it created. */
  | { step: "preview"; typed: string; preview: { tasks: number; lists: number }; revoked?: true }
  /** The preview failed with the adapter's own code (unavailable or a bad answer): only the server's own copy can be removed. */
  | { step: "server_only"; typed: string };

const REVOKED_TEXT = (name: string) =>
  `The server no longer accepts ${name}'s credential, so it can't tell what removing would delete. Removing clears the adapter's own copy of its settings; its tasks and lists stay.`;

const credentialRevoked = (body: unknown): boolean => (body as { credential_revoked?: unknown } | null)?.credential_revoked === true;

/** The confirm body: server_only goes only from the server-only step, which is reached only by the adapter's own failure. */
export function removeRequestBody(flow: RemoveFlow): Record<string, unknown> {
  return flow.step === "server_only" ? { confirm: flow.typed, server_only: true } : { confirm: flow.typed };
}

export function afterRemovePreview(r: ActionResult, name = "this adapter"): { flow: RemoveFlow | null; notice: Notice | null; reload: boolean } {
  if (r.ok) {
    const p = (r.body as { preview?: { tasks?: unknown; lists?: unknown } } | null)?.preview;
    if (p && typeof p.tasks === "number" && typeof p.lists === "number") {
      const revoked = credentialRevoked(r.body);
      const preview = { tasks: p.tasks, lists: p.lists };
      return {
        flow: { step: "preview", typed: "", preview, ...(revoked ? { revoked: true as const } : {}) },
        notice: revoked ? say("error", REVOKED_TEXT(name)) : null,
        reload: revoked,
      };
    }
    return { flow: null, notice: say("error", "The adapter sent an answer Potem couldn't read."), reload: false };
  }
  // `reason` comes from the server's error code (adapter-api.ts failureOf).
  if (r.reason === "unavailable" || r.reason === "bad_answer") return { flow: { step: "server_only", typed: "" }, notice: null, reload: false };
  // Its stored credential won't open, so it can delete nothing: only the server's side can go.
  if (r.reason === "unreadable") return { flow: { step: "server_only", typed: "" }, notice: say("error", `${name} can't read its saved secrets, so it can't remove its tasks. You can remove it from the server only.`), reload: false };
  return { flow: null, notice: say("error", r.message), reload: false };
}

export function afterRemoveConfirm(flow: RemoveFlow, r: ActionResult, name: string): { done: boolean; flow: RemoveFlow | null; notice: Notice; reload: boolean } {
  if (!r.ok) return { done: false, flow, notice: say("error", r.message), reload: false };
  // The server answers server_only itself, and only for a request that asked for it.
  const serverOnly = (r.body as { removed?: unknown } | null)?.removed === "server_only";
  const revoked = credentialRevoked(r.body);
  const text = serverOnly
    ? `${name} was removed from the server only. Its tasks and lists stay, and its own copy of its settings isn't cleared.`
    : revoked
      ? REVOKED_TEXT(name)
      : `Removing ${name}. Its tasks and lists are being deleted.`;
  return { done: true, flow: null, notice: say("ok", text), reload: revoked };
}
