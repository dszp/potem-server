// The requests of the adapter settings screen (docs/SYNC-API.md 5.8) over the
// host's Transport.api, and what each answer means to the page. Every answer
// the server can give becomes a result the view shows in one sentence; none
// throws except SignedOutError, which the app's sign-out flow already handles.
//
// Why a save refetches: the settings' `rev` moves with every save, and a secret
// is sealed to one rev (the HKDF info carries it), so the form the owner sees
// next must be the one the adapter holds now. After a 503 the save may still
// have landed, so the form is read again then too.

import type { SealedSecret } from "@potem/adapters/seal";
import { type ApiFetch, NetworkError, SignedOutError } from "./host.ts";
import {
  type AdapterEntry,
  type SettingsAnswer,
  codeText,
  parseAdapters,
  parseSettingsAnswer,
  secretFieldIds,
  withoutSecrets,
} from "./adapter-form.ts";

export type FailureReason = "busy" | "unavailable" | "bad_answer" | "network" | "unreadable" | "invalid_state" | "refused" | "other";

export interface Failure {
  ok: false;
  reason: FailureReason;
  /** One sentence for the owner. */
  message: string;
  status: number | null;
  body: unknown;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const BUSY = "The adapter is busy. Try again shortly.";

const CODE_MESSAGES: Record<string, string> = {
  unknown_action: "The adapter doesn't know that action.",
  bad_json: "The adapter couldn't read the request.",
  adapter_forbidden: "This account can't change adapter settings.",
  body_too_large: "The settings are too large to send.",
  invalid_configuration: "The server's adapter configuration is invalid.",
};

/**
 * The failure an answer with this status and body stands for. The adapter's own
 * failures are told by the server's error code (`adapter_unavailable`,
 * `adapter_bad_response`), never by the status alone: the BFF and the edge
 * answer 502 and 503 too, and those say nothing about whether a save landed or
 * whether the adapter can be removed from the server alone.
 */
export function failureOf(status: number, body: unknown): Failure {
  const error = isObject(body) && typeof body.error === "string" ? body.error : null;
  const fail = (reason: FailureReason, message: string): Failure => ({ ok: false, reason, message, status, body });
  if (status === 409 && error === "busy") return fail("busy", BUSY);
  if (status === 409 && error === "invalid_state" && isObject(body) && body.reason === "forget_pending") {
    return fail("invalid_state", "The adapter is still being cleared after an account change. Try again shortly.");
  }
  if (status === 409 && error === "invalid_state") {
    const state = isObject(body) && typeof body.state === "string" ? body.state : null;
    if (state === "enabling") return fail("invalid_state", "The adapter is still starting. Try again shortly.");
    if (state === "removing") return fail("invalid_state", "The adapter is being removed.");
    return fail("invalid_state", state === null ? "The adapter can't do that in its current state." : `The adapter can't do that while it is ${state}.`);
  }
  if (error === "secrets_unreadable") return fail("unreadable", "The adapter can't read its saved secrets, for example after its sealing key changed.");
  if (error === "adapter_unavailable") return fail("unavailable", "The adapter isn't answering. Try again shortly.");
  if (error === "adapter_bad_response") return fail("bad_answer", "The adapter sent an answer Potem couldn't read.");
  const known = error === null ? null : (codeText(error) ?? (Object.hasOwn(CODE_MESSAGES, error) ? CODE_MESSAGES[error] : null));
  if (known !== null) return fail("refused", known);
  if (status === 404) return fail("other", "The server doesn't know this adapter.");
  if (status === 502 || status === 503) return fail("other", "The server isn't answering. Try again shortly.");
  // A code nobody here knows is shown as it came.
  return fail("other", error === null ? "The request didn't go through." : `The request didn't go through (${error}).`);
}

const noConnection = (): Failure => ({ ok: false, reason: "network", message: "No connection. Check it and try again.", status: null, body: null });

async function readJson(res: Response): Promise<unknown> {
  return res.json().catch(() => null);
}

/** Runs `fn`, turning a lost connection into a Failure and letting everything else, SignedOutError included, through. */
async function guarded<T>(fn: () => Promise<T>): Promise<T | Failure> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof NetworkError) return noConnection();
    throw e;
  }
}

const base = (id: string) => `adapters/${id}`;

export async function loadAdapters(api: ApiFetch, signal?: AbortSignal): Promise<{ ok: true; adapters: AdapterEntry[] } | Failure> {
  return guarded(async () => {
    const res = await api("adapters", signal ? { signal } : undefined);
    const body = await readJson(res);
    if (!res.ok) return failureOf(res.status, body);
    const adapters = parseAdapters(body);
    return adapters === null ? failureOf(502, { error: "adapter_bad_response" }) : { ok: true as const, adapters };
  });
}

export async function loadSettings(api: ApiFetch, id: string, signal?: AbortSignal): Promise<{ ok: true; answer: SettingsAnswer } | Failure> {
  return guarded(async () => {
    const res = await api(`${base(id)}/settings`, signal ? { signal } : undefined);
    const body = await readJson(res);
    if (!res.ok) return failureOf(res.status, body);
    const answer = parseSettingsAnswer(body);
    return answer === null ? failureOf(502, { error: "adapter_bad_response" }) : { ok: true as const, answer };
  });
}

export type SaveOutcome =
  | { kind: "saved" }
  /** 422: `errors` by the field's dotted path; "" holds an error with no field. */
  | { kind: "field_errors"; errors: Record<string, string> }
  /** 409 stale_settings: the form is older than the adapter's settings. */
  | { kind: "stale" }
  | { kind: "failed"; reason: FailureReason; message: string };

/**
 * Re-reads /sync/info through `refresh`, so what the task detail shows of the
 * adapter (its synced fields) follows a change. A failed read is the next
 * pull's to repair; it never reaches the owner.
 */
export async function refreshQuietly(refresh: (() => Promise<void>) | undefined): Promise<void> {
  try {
    await refresh?.();
  } catch {
    // Nothing to tell the owner: the settings were saved either way.
  }
}

export interface SaveDeps {
  api: ApiFetch;
  /** Called after a save that went through. */
  refreshInfo?: () => Promise<void>;
  sealSecret(publicKey: string, adapterId: string, fieldId: string, rev: number, plaintext: string): Promise<SealedSecret>;
}

/**
 * PUT the form's values, with each typed secret sealed to the adapter at the
 * rev the form was read at, then GET the settings again. `answer` is that
 * fresh read, or null when none was made (the save was refused) or it failed.
 */
export async function saveSettings(
  deps: SaveDeps,
  id: string,
  form: SettingsAnswer,
  values: Record<string, unknown>,
  secrets: Record<string, string>,
): Promise<{ outcome: SaveOutcome; answer: SettingsAnswer | null }> {
  const refused = (message: string): { outcome: SaveOutcome; answer: null } => ({ outcome: { kind: "failed", reason: "other", message }, answer: null });
  const typed = secretFieldIds(form.schema.fields).filter((f) => (secrets[f] ?? "") !== "");
  const sealed: Record<string, SealedSecret> = {};
  if (typed.length > 0) {
    if (form.public_key === null) return refused("A token can't be changed while the adapter is being removed.");
    try {
      for (const f of typed) sealed[f] = await deps.sealSecret(form.public_key, id, f, form.rev, secrets[f]);
    } catch {
      // The Error's message is a code; nothing in it helps the owner.
      return refused("The token couldn't be encrypted. Reload the settings and try again.");
    }
  }
  const body = JSON.stringify({
    rev: form.rev,
    values: withoutSecrets(form.schema.fields, values),
    ...(typed.length > 0 ? { sealed_secrets: sealed } : {}),
  });
  let outcome: SaveOutcome;
  let reload = false;
  try {
    const res = await deps.api(`${base(id)}/settings`, { method: "PUT", body });
    const answered = await readJson(res);
    if (res.ok) {
      outcome = { kind: "saved" };
      reload = true;
      await refreshQuietly(deps.refreshInfo);
    } else if (res.status === 422 && isObject(answered) && Array.isArray(answered.errors)) {
      const errors: Record<string, string> = {};
      for (const e of answered.errors) if (isObject(e) && typeof e.message === "string") errors[typeof e.field === "string" ? e.field : ""] ??= e.message;
      outcome = { kind: "field_errors", errors };
    } else if (res.status === 409 && isObject(answered) && answered.error === "stale_settings") {
      outcome = { kind: "stale" };
    } else {
      const f = failureOf(res.status, answered);
      outcome = { kind: "failed", reason: f.reason, message: f.message };
      // Only the adapter's own timeout leaves a save's outcome unknown.
      reload = f.reason === "unavailable";
    }
  } catch (e) {
    if (!(e instanceof NetworkError)) throw e;
    return { outcome: { kind: "failed", reason: "network", message: noConnection().message }, answer: null };
  }
  if (!reload) return { outcome, answer: null };
  const fresh = await loadSettings(deps.api, id);
  return { outcome, answer: fresh.ok ? fresh.answer : null };
}

export type ActionResult = { ok: true; status: number; body: unknown } | Failure;

/** POST an action: with a JSON body when `body` is given, else bodiless. */
export async function runAdapterAction(
  api: ApiFetch,
  id: string,
  action: string,
  body?: Record<string, unknown>,
  /** Called after an action that went through. */
  refreshInfo?: () => Promise<void>,
): Promise<ActionResult> {
  return guarded(async () => {
    const res = await api(`${base(id)}/actions/${action}`, { method: "POST", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const answered = await readJson(res);
    if (!res.ok) return failureOf(res.status, answered);
    await refreshQuietly(refreshInfo);
    return { ok: true as const, status: res.status, body: answered };
  });
}

export { SignedOutError };
