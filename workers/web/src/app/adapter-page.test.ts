import { describe, expect, it } from "vitest";
import { type SettingsAnswer, parseSettingsAnswer } from "./adapter-form.ts";
import { failureOf, type ActionResult, type Failure, type SaveOutcome } from "./adapter-api.ts";
import {
  POLL_GIVE_UP,
  adoptAnswer,
  afterAction,
  afterPoll,
  afterRemoveConfirm,
  afterRemovePreview,
  afterSave,
  dropRow,
  edit,
  editSecret,
  emptyPage,
  pollDelayMs,
  pollStart,
  refreshStatus,
  removeRequestBody,
  tickReady,
} from "./adapter-page.ts";

const SCHEMA = {
  fields: [
    { id: "token", type: "secret", label: "API token" },
    { id: "contact", type: "text", label: "Contact" },
    { id: "teams", type: "group", repeat: true, label: "Teams", fields: [{ id: "todos", type: "list_ref", label: "List" }] },
  ],
};

function answer(over: { rev?: number; state?: string; key?: string | null; values?: Record<string, unknown>; status?: Record<string, unknown> } = {}): SettingsAnswer {
  const a = parseSettingsAnswer({
    schema: SCHEMA,
    values: over.values ?? { token: { set: false, expires: null }, contact: "saved@example.com", teams: { aaaa: { todos: "list-1" } } },
    public_key: over.key === undefined ? "KEY" : over.key,
    rev: over.rev ?? 3,
    status: { state: over.state ?? "active", writes: "off", dry_run_completed: false, token_expires: null, last_pass: null, removal: null, ...over.status },
    list_choices: [{ sid: "list-1", name: "Inbox" }],
  });
  if (a === null) throw new Error("bad answer");
  return a;
}

const failure = (reason: Failure["reason"], message = "msg", status: number | null = null): Failure => ({ ok: false, reason, message, status, body: null });
const ok = (body: unknown = {}): ActionResult => ({ ok: true, status: 200, body });

describe("adopting and refreshing", () => {
  it("adopts the whole answer on first load and clears typed secrets", () => {
    const s = adoptAnswer({ ...emptyPage, secrets: { token: "x" } }, answer());
    expect(s.values).toMatchObject({ contact: "saved@example.com" });
    expect(s.secrets).toEqual({});
    expect(s.answer?.rev).toBe(3);
  });

  it("a status refresh never overwrites edited values or a typed token", () => {
    let s = adoptAnswer(emptyPage, answer());
    s = edit(s, ["contact"], "typing@example.com");
    s = editSecret(s, "token", "pasted-token");
    // The adapter's answer meanwhile: other values, a new rev, a new state and key.
    const fresh = answer({ rev: 9, state: "enabling", key: "KEY2", values: { token: { set: true, expires: null }, contact: "other@example.com", teams: {} } });
    const r = refreshStatus(s, fresh);
    expect(r.values).toMatchObject({ contact: "typing@example.com" });
    expect(r.secrets).toEqual({ token: "pasted-token" });
    expect(r.answer?.status.state).toBe("enabling");
    expect(r.answer?.public_key).toBe("KEY2");
    // The form stays the one the edits were made on, so a secret seals at the rev it was read at.
    expect(r.answer?.rev).toBe(3);
    expect(r.answer?.values).toEqual(s.answer?.values);
  });

  it("removing a row and editing it are the owner's, and survive a refresh", () => {
    let s = adoptAnswer(emptyPage, answer());
    s = dropRow(s, ["teams", "aaaa"]);
    expect((refreshStatus(s, answer({ state: "removing" })).values.teams as object)).toEqual({});
  });
});

describe("after a save", () => {
  const saved: SaveOutcome = { kind: "saved" };
  it("adopts the fresh answer and empties the secret input", () => {
    let s = adoptAnswer(emptyPage, answer());
    s = editSecret(edit(s, ["contact"], "new@example.com"), "token", "pasted");
    const r = afterSave(s, { outcome: saved, answer: answer({ rev: 4, values: { token: { set: true, expires: null }, contact: "new@example.com", teams: {} } }) });
    expect(r.secrets).toEqual({});
    expect(r.answer?.rev).toBe(4);
    expect(r.notice).toEqual({ kind: "message", tone: "ok", text: "Saved." });
  });

  it("still empties the secret when the refetch failed, and keeps the values", () => {
    let s = adoptAnswer(emptyPage, answer());
    s = editSecret(edit(s, ["contact"], "new@example.com"), "token", "pasted");
    const r = afterSave(s, { outcome: saved, answer: null });
    expect(r.secrets).toEqual({});
    expect(r.values).toMatchObject({ contact: "new@example.com" });
  });

  it("keeps edits and the token when the save is refused", () => {
    let s = adoptAnswer(emptyPage, answer());
    s = editSecret(edit(s, ["contact"], "new@example.com"), "token", "pasted");
    const field = afterSave(s, { outcome: { kind: "field_errors", errors: { contact: "Enter an email address." } }, answer: null });
    expect(field.errors).toEqual({ contact: "Enter an email address." });
    expect(field.secrets).toEqual({ token: "pasted" });
    expect(field.values).toMatchObject({ contact: "new@example.com" });
    const stale = afterSave(s, { outcome: { kind: "stale" }, answer: null });
    expect(stale.notice).toEqual({ kind: "stale" });
    expect(stale.secrets).toEqual({ token: "pasted" });
    const busy = afterSave(s, { outcome: { kind: "failed", reason: "busy", message: "The adapter is busy. Try again shortly." }, answer: null });
    expect(busy.notice).toEqual({ kind: "message", tone: "error", text: "The adapter is busy. Try again shortly." });
    expect(busy.values).toMatchObject({ contact: "new@example.com" });
  });

  it("after a 503 adopts the form it read back (the scope may have changed) but keeps the typed token", () => {
    let s = adoptAnswer(emptyPage, answer());
    s = editSecret(s, "token", "pasted");
    const r = afterSave(s, { outcome: { kind: "failed", reason: "unavailable", message: "The adapter isn't answering. Try again shortly." }, answer: answer({ rev: 5 }) });
    expect(r.answer?.rev).toBe(5);
    expect(r.secrets).toEqual({ token: "pasted" });
    expect(r.notice).toMatchObject({ tone: "error" });
  });
});

describe("actions", () => {
  it("confirm_deletions says so and hides its button until the held count changes", () => {
    let s = adoptAnswer(emptyPage, answer({ state: "error", status: { pending_deletions: 9 } }));
    s = afterAction(s, "confirm_deletions", ok());
    expect(s.notice).toEqual({ kind: "message", tone: "ok", text: "Confirmed; deletions run at the next sync." });
    expect(s.confirmedDeletions).toBe(9);
    // The next poll still shows 9 held: still confirmed.
    expect(refreshStatus(s, answer({ status: { pending_deletions: 9 } })).confirmedDeletions).toBe(9);
    // A new hold of another size is a new question.
    expect(refreshStatus(s, answer({ status: { pending_deletions: 12 } })).confirmedDeletions).toBeNull();
    expect(refreshStatus(s, answer({ status: { pending_deletions: null } })).confirmedDeletions).toBeNull();
  });

  it("shows a refused action's message", () => {
    const s = afterAction(adoptAnswer(emptyPage, answer()), "enable", failure("busy", "The adapter is busy. Try again shortly."));
    expect(s.notice).toEqual({ kind: "message", tone: "error", text: "The adapter is busy. Try again shortly." });
  });

  it("test_token reports the team count", () => {
    const s = afterAction(adoptAnswer(emptyPage, answer()), "test_token", ok({ ok: true, teams: 2 }));
    expect(s.notice).toEqual({ kind: "message", tone: "ok", text: "The token works. 2 teams found." });
  });
});

describe("polling", () => {
  it("waits while a request is in flight", () => {
    expect(tickReady(false, false)).toBe(true);
    expect(tickReady(true, false)).toBe(false);
    expect(tickReady(false, true)).toBe(false);
  });

  it("backs off after failures, to a cap", () => {
    expect(pollDelayMs(0)).toBe(10_000);
    expect(pollDelayMs(1)).toBe(20_000);
    expect(pollDelayMs(2)).toBe(40_000);
    expect(pollDelayMs(10)).toBe(80_000);
  });

  it("keeps polling while the adapter is enabling or removing, and refreshes the status only", () => {
    const r = afterPoll(pollStart, "enabling", { kind: "ok", answer: answer({ state: "enabling" }) }, "Ninety");
    expect(r.poll).toEqual({ failures: 0, stopped: null });
    expect(r.refresh?.status.state).toBe("enabling");
  });

  it("stops when the state leaves enabling", () => {
    const r = afterPoll(pollStart, "enabling", { kind: "ok", answer: answer({ state: "active" }) }, "Ninety");
    expect(r.poll.stopped).toBe("settled");
    expect(r.refresh?.status.state).toBe("active");
  });

  it("stops and says removed when a removal ends (state off, or the adapter gone)", () => {
    const done = afterPoll(pollStart, "removing", { kind: "ok", answer: answer({ state: "off" }) }, "Ninety");
    expect(done.poll.stopped).toBe("removed");
    expect(done.notice).toEqual({ kind: "message", tone: "ok", text: "Ninety was removed." });
    const gone = afterPoll(pollStart, "removing", { kind: "gone" }, "Ninety");
    expect(gone.poll.stopped).toBe("removed");
    expect(gone.notice).toEqual({ kind: "message", tone: "ok", text: "Ninety was removed." });
    expect(gone.refresh).toBeNull();
  });

  it("counts failures, backs off, then stops with a notice", () => {
    let ps = pollStart;
    for (let i = 1; i < POLL_GIVE_UP; i++) {
      const r = afterPoll(ps, "enabling", { kind: "error" }, "Ninety");
      expect(r.poll).toEqual({ failures: i, stopped: null });
      expect(r.notice).toBeNull();
      ps = r.poll;
    }
    const last = afterPoll(ps, "enabling", { kind: "error" }, "Ninety");
    expect(last.poll.stopped).toBe("unreadable");
    expect(last.notice).toEqual({ kind: "message", tone: "error", text: "The settings couldn't be read. Reload the page to check again." });
    // One good read in between resets the count.
    const mid = afterPoll({ failures: 3, stopped: null }, "enabling", { kind: "ok", answer: answer({ state: "enabling" }) }, "Ninety");
    expect(mid.poll.failures).toBe(0);
  });
});

describe("the remove flow", () => {
  it("a preview that answered offers the typed confirmation", () => {
    const r = afterRemovePreview(ok({ preview: { tasks: 4, lists: 1 } }));
    expect(r.flow).toEqual({ step: "preview", typed: "", preview: { tasks: 4, lists: 1 } });
    expect(r.notice).toBeNull();
    expect(r.reload).toBe(false);
  });

  it("offers server-only removal only when the preview itself got 502 or 503", () => {
    expect(afterRemovePreview(failure("unavailable")).flow).toEqual({ step: "server_only", typed: "" });
    expect(afterRemovePreview(failure("bad_answer")).flow).toEqual({ step: "server_only", typed: "" });
    for (const reason of ["busy", "invalid_state", "refused", "network", "other"] as const) {
      const r = afterRemovePreview(failure(reason, "no"));
      expect(r.flow).toBeNull();
      expect(r.notice).toEqual({ kind: "message", tone: "error", text: "no" });
    }
    // An answer that isn't a preview is an error, not a way out.
    expect(afterRemovePreview(ok({})).flow).toBeNull();
  });

  it("after a confirmed removal is done; the server's server_only answer is worded as such", () => {
    const flow = { step: "preview", typed: "Ninety", preview: { tasks: 4, lists: 1 } } as const;
    const started = afterRemoveConfirm(flow, ok({ state: "removing" }), "Ninety");
    expect(started.done).toBe(true);
    expect(started.notice.kind === "message" && started.notice.text).toContain("Removing Ninety");
    const only = afterRemoveConfirm(flow, ok({ removed: "server_only" }), "Ninety");
    expect(only.done).toBe(true);
    expect(only.notice.kind === "message" && only.notice.text).toBe("Ninety was removed from the server only. Its tasks and lists stay, and its own copy of its settings isn't cleared.");
  });

  it("sends server_only only from the server-only step", () => {
    expect(removeRequestBody({ step: "preview", typed: "Ninety", preview: { tasks: 4, lists: 1 } })).toEqual({ confirm: "Ninety" });
    expect(removeRequestBody({ step: "server_only", typed: "Ninety" })).toEqual({ confirm: "Ninety", server_only: true });
  });

  it("offers the server-only step only for the adapter's own failure codes", () => {
    const edge = failureOf(503, { error: "service_unavailable" });
    expect(afterRemovePreview(edge).flow).toBeNull();
    expect(afterRemovePreview(failureOf(502, null)).flow).toBeNull();
    expect(afterRemovePreview(failureOf(503, { error: "adapter_unavailable", retry: true })).flow).toEqual({ step: "server_only", typed: "" });
    expect(afterRemovePreview(failureOf(502, { error: "adapter_bad_response" })).flow).toEqual({ step: "server_only", typed: "" });
    // The adapter can't open its own stored credential: it can't remove anything either.
    const unreadable = afterRemovePreview(failureOf(422, { error: "secrets_unreadable" }));
    expect(unreadable.flow).toEqual({ step: "server_only", typed: "" });
    expect((unreadable.notice as { text: string }).text).toMatch(/can't read/);
  });

  it("a confirmed removal answered credential_revoked says what happened and asks for a reload", () => {
    const flow = { step: "preview", typed: "Ninety", preview: { tasks: 0, lists: 0 } } as const;
    const r = afterRemoveConfirm(flow, ok({ state: "removing", preview: { tasks: 0, lists: 0 }, credential_revoked: true }), "Ninety");
    expect(r.done).toBe(true);
    expect(r.notice.kind === "message" && r.notice.text).toContain("no longer accepts");
    expect(r.notice.kind === "message" && r.notice.text).toContain("lists stay");
    expect(r.reload).toBe(true);
    expect(afterRemoveConfirm(flow, ok({ state: "removing" }), "Ninety").reload).toBe(false);
  });

  it("a preview answered credential_revoked keeps the flow, says so, and asks for a reload", () => {
    const r = afterRemovePreview(ok({ preview: { tasks: 0, lists: 0 }, credential_revoked: true }));
    expect(r.flow).toEqual({ step: "preview", typed: "", preview: { tasks: 0, lists: 0 }, revoked: true });
    expect(r.notice?.kind === "message" && r.notice.text).toContain("no longer accepts");
    expect(r.reload).toBe(true);
  });

  it("a confirm that fails after a good preview shows an error and keeps the flow, sending nothing else", () => {
    const flow = { step: "preview", typed: "Ninety", preview: { tasks: 4, lists: 1 } } as const;
    const r = afterRemoveConfirm(flow, failure("unavailable", "The adapter isn't answering. Try again shortly."), "Ninety");
    expect(r.done).toBe(false);
    expect(r.flow).toBe(flow);
    expect(r.notice).toEqual({ kind: "message", tone: "error", text: "The adapter isn't answering. Try again shortly." });
  });
});
