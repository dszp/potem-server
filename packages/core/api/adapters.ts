// The owner's adapter settings (docs/superpowers/specs/2026-12-02-ninety-adapter-design.md,
// "Settings from the apps"): /api/v1/adapters/*, relayed to the adapter named
// in ADAPTERS through the host's transport (ports.ts AdapterTransport: a
// service binding on Cloudflare, an in-process call on Node).
//
// The transport is the authentication: nothing the server sends the adapter
// identifies the owner, and the owner's token never leaves the server. What
// comes back is never passed through: the server reads the status and a JSON
// body within bounds and builds its own answer, so an adapter can't set a
// header, a cookie or a redirect on the owner's session, and never answers
// 401 or 403 (which the apps read as the owner's sign-in ending).
//
// The server, not the adapter, decides two things here: the lists offered in
// the form (list_choices, so the adapter never reads lists outside its scope)
// and the adapter's scope, read from the owner's own PUT body.
import type { Caller } from "../adapters/auth";
import { listRefPaths, listRefValues, readListRef } from "../adapters/list-refs";
import { AdaptersConfigError, isAdapterState, parseAdapters, type AdapterEntry } from "../adapters/registry";
import { log } from "../log";
import { ownerIndex } from "../owner-index";
import type { AdapterTransport, AppEnv } from "../ports";
import { readBytes, TOO_LARGE } from "./mutations";
import { json } from "./respond";

export const ADAPTER_ACTIONS = ["enable", "pause", "resume", "test_token", "remove", "confirm_deletions"] as const;
// The task fields an adapter may report it keeps in step (PUT /adapter/self).
export const SELF_SYNCED_FIELDS = ["title", "body", "due", "status"] as const;

// The owner's request body, at most this.
export const RELAY_REQUEST_MAX_BYTES = 64 * 1024;
// The adapter's answer body, at most this.
export const RELAY_RESPONSE_MAX_BYTES = 256 * 1024;
export const RELAY_TIMEOUT_MS = 10_000;
// An enable still `enabling` this long after it began, with no credential
// committed since, was cut off (a cancelled request, a restart) before it
// could finish or undo itself: the relay deadline plus a margin.
export const ENABLE_STALE_MS = RELAY_TIMEOUT_MS + 20_000;
const RETRY_AFTER_S = "30";
// The only statuses an adapter may answer with.
const RELAYED_STATUSES = new Set([200, 204, 409, 422]);
// The adapter's side of the relay. Never resolved: the transport delivers it.
const ADAPTER_ORIGIN = "https://adapter.internal";
// Enable's one-time hand-over of the adapter's new credential.
// Named for Cloudflare, whose tail redaction covers header names that contain "token".
const CREDENTIAL_HEADER = "x-potem-adapter-token";

export type AdapterAnswer = { kind: "answer"; status: number; body: unknown } | { kind: "failed"; response: Response };

const unavailable = (): AdapterAnswer => ({
  kind: "failed",
  response: json({ error: "adapter_unavailable", retry: true }, 503, { "retry-after": RETRY_AFTER_S }),
});
const badResponse = (): AdapterAnswer => ({ kind: "failed", response: json({ error: "adapter_bad_response" }, 502) });
const forbidden = () => json({ error: "adapter_forbidden" }, 403);
const notFound = () => json({ error: "not_found" }, 404);
const noContent = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
const saved = (r: AdapterAnswer) => r.kind === "answer" && (r.status === 200 || r.status === 204);

export interface AdapterSummary {
  id: string;
  name: string;
  icon: string;
  state: string;
  synced_fields: string[];
  // A short code the adapter reports while something needs the owner (SYNC-API 5.8), or null.
  problem: string | null;
}

// Every adapter in `known` with its stored state (none stored is off).
async function summaries(env: AppEnv, known: AdapterEntry[]): Promise<AdapterSummary[]> {
  // No adapters: none, without asking the index.
  if (known.length === 0) return [];
  const states = new Map((await ownerIndex(env).adapterStates()).map((s) => [s.id, s]));
  return known.map((a) => ({
    id: a.id,
    name: a.name,
    icon: a.icon,
    state: states.get(a.id)?.state ?? "off",
    synced_fields: states.get(a.id)?.synced_fields ?? [],
    problem: states.get(a.id)?.problem ?? null,
  }));
}

// GET /api/v1/adapters — every adapter in ADAPTERS with its state.
export async function listAdapters(env: AppEnv, caller: Caller): Promise<Response> {
  if (caller.kind !== "owner") return forbidden();
  const known = configured(env);
  if (known instanceof Response) return known;
  return json(await summaries(env, known));
}

// The adapters /sync/info lists. An ADAPTERS that doesn't parse lists none
// (logged by configured()): it fails the adapter routes, not /sync/info.
export async function syncInfoAdapters(env: AppEnv): Promise<AdapterSummary[]> {
  const known = configured(env);
  return known instanceof Response ? [] : summaries(env, known);
}

// -- The adapter's own report --------------------------------------------------------
// GET|PUT /api/v1/adapter/self, reached only through the adapter entry
// (adapters/auth.ts ADAPTER_ROUTES). An owner caller gets not_found: the
// route isn't theirs.

const SELF_MAX_BYTES = 16 * 1024;
const SELF_KEYS = new Set(["state", "synced_fields", "removed", "problem"]);
// A problem code: lowercase, digits and underscores, at most 40 characters.
const PROBLEM = /^[a-z][a-z0-9_]{0,39}$/;

// GET /api/v1/adapter/self — what the adapter needs before it writes: its
// state, whether the feed carries every task's sub-resources, how many of
// its tasks still lack them, and how many look-alike links its lists hold.
export async function getAdapterSelf(env: AppEnv, caller: Caller): Promise<Response> {
  if (caller.kind !== "adapter") return notFound();
  const index = ownerIndex(env);
  const [states, info, status] = await Promise.all([
    index.adapterStates(),
    index.syncInfo(),
    index.adapterSelfStatus(caller.adapterId),
  ]);
  const mine = states.find((s) => s.id === caller.adapterId);
  return json({
    state: mine?.state ?? "off",
    synced_fields: mine?.synced_fields ?? [],
    sub_resources: info.capabilities.sub_resources,
    backfill_remaining: status.backfill_remaining,
    backfill_failing: status.backfill_failing,
    look_alike: status.look_alike,
  });
}

// PUT /api/v1/adapter/self { state, synced_fields, problem?, removed? } — the adapter
// reports its state, and what needs the owner (problem; absent or null is none). `removed: true` (with state off) ends a remove: the
// server deletes everything it holds for the adapter, its credential included.
export async function putAdapterSelf(req: Request, env: AppEnv, caller: Caller): Promise<Response> {
  if (caller.kind !== "adapter") return notFound();
  const bad = (detail: string) => json({ error: "bad_self", detail }, 400);
  const bytes = await readBytes(req, SELF_MAX_BYTES);
  if (bytes === TOO_LARGE) return json({ error: "body_too_large", max: SELF_MAX_BYTES }, 413);
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes ?? new Uint8Array()));
  } catch {
    return json({ error: "bad_json" }, 400);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return bad("not an object");
  const extra = Object.keys(body).filter((k) => !SELF_KEYS.has(k));
  if (extra.length) return bad(`unknown keys: ${extra.join(", ")}`);
  const { state, synced_fields, removed } = body as Record<string, unknown>;
  // Only the server's enable enters enabling.
  if (!isAdapterState(state) || state === "enabling") return bad("state");
  if (
    !Array.isArray(synced_fields) ||
    !synced_fields.every((f) => (SELF_SYNCED_FIELDS as readonly unknown[]).includes(f)) ||
    new Set(synced_fields).size !== synced_fields.length
  ) {
    return bad("synced_fields");
  }
  if (removed !== undefined && typeof removed !== "boolean") return bad("removed");
  const { problem } = body as Record<string, unknown>;
  if (problem !== undefined && problem !== null && (typeof problem !== "string" || !PROBLEM.test(problem))) return bad("problem");
  const index = ownerIndex(env);
  if (removed) {
    if (state !== "off") return bad("removed needs state off");
    await index.deleteAdapter(caller.adapterId);
    return noContent();
  }
  const reported = await index.reportAdapterSelf(caller.adapterId, { state, synced_fields: synced_fields as string[], problem: (problem as string | null | undefined) ?? null }, ENABLE_STALE_MS);
  if (!reported.ok) return json({ error: "invalid_state", state: reported.state }, 409);
  return noContent();
}

// The relay's deadline for one adapter call; tests shorten it.
export interface RelayOptions {
  timeoutMs?: number;
}

// How long the server waits for one adapter to forget on an identity change.
export const FORGET_TIMEOUT_MS = 5_000;

// Tells one adapter to wipe its own store. Cleared from the index's pending
// set only when the adapter confirms with a 2xx; a timeout, a 409 busy, a
// refusal or an unreachable adapter leaves it pending.
async function tryForget(env: AppEnv, id: string, timeoutMs: number): Promise<boolean> {
  let forgot = false;
  try {
    const r = await callAdapter(env.adapterTransport, id, adapterRequest("/forget", null, null, {}, "POST"), timeoutMs);
    forgot = r.kind === "answer" && (r.status === 200 || r.status === 204);
    if (forgot) await ownerIndex(env).clearAdapterForgetPending(id);
  } catch (e) {
    log.warn("adapter_forget_failed", { adapter: id, error: e instanceof Error ? e.name : "unknown" });
  }
  log[forgot ? "info" : "warn"]("adapter_forget", { adapter: id, forgot });
  return forgot;
}

// The owner of the index changed (core/auth/microsoft.ts wipeIdentityScopedState):
// every configured adapter must wipe its own store, so the previous owner's
// token and data don't survive in it. Server-originated: the owner's routes
// reach only the actions in ADAPTER_ACTIONS and /settings, never /forget, and
// the adapter calls neither Potem nor its service. Each adapter is marked
// pending first and cleared on its confirmed forget; while any mark stands the
// owner's requests for that adapter are refused (forgetBlock) and the host's
// heartbeat retries (retryPendingForgets). Never throws, and waits at most the
// timeout for each adapter.
export async function forgetAdapters(env: AppEnv, opts: { forgetTimeoutMs?: number } = {}): Promise<void> {
  let known: AdapterEntry[];
  try {
    known = parseAdapters(env.ADAPTERS);
  } catch (e) {
    log.warn("adapter_forget_skipped", { error: e instanceof Error ? e.name : "unknown" });
    return;
  }
  try {
    await ownerIndex(env).markAdapterForgetPending(known.map((a) => a.id));
  } catch (e) {
    log.error("adapter_forget_mark_failed", { error: e instanceof Error ? e.name : "unknown" });
    return;
  }
  await Promise.all(known.map((a) => tryForget(env, a.id, opts.forgetTimeoutMs ?? FORGET_TIMEOUT_MS)));
}

// Retries every pending forget (before an owner's adapter request, and on each
// host's heartbeat) and returns the ids still pending. An id missing from
// ADAPTERS can't be reached, so it keeps its mark. Returns null when the
// pending state can't be read: callers must not take that for "nothing
// pending" (forgetBlock refuses the owner's request; only the heartbeat may
// treat it as nothing to do). Never throws.
export async function retryPendingForgets(env: AppEnv, opts: { forgetTimeoutMs?: number } = {}): Promise<string[] | null> {
  try {
    const index = ownerIndex(env);
    const pending = await index.adapterForgetPending();
    if (pending.length === 0) return [];
    let known: AdapterEntry[] = [];
    try {
      known = parseAdapters(env.ADAPTERS);
    } catch {
      return pending;
    }
    const ids = new Set(known.map((a) => a.id));
    await Promise.all(pending.filter((id) => ids.has(id)).map((id) => tryForget(env, id, opts.forgetTimeoutMs ?? FORGET_TIMEOUT_MS)));
    return await index.adapterForgetPending();
  } catch (e) {
    log.error("adapter_forget_retry_failed", { error: e instanceof Error ? e.name : "unknown" });
    return null;
  }
}

// The refusal an owner's request for this adapter gets while its forget is
// pending (409), or while that can't be told (503, the relay's usual shape).
async function forgetBlock(env: AppEnv, id: string): Promise<Response | null> {
  const pending = await retryPendingForgets(env);
  if (pending === null) return json({ error: "adapter_unavailable", retry: true }, 503, { "retry-after": RETRY_AFTER_S });
  if (!pending.includes(id)) return null;
  return json({ error: "invalid_state", reason: "forget_pending", state: "error" }, 409);
}

// POST /api/v1/adapters/{id}/actions/{action}.
export async function adapterAction(
  req: Request,
  env: AppEnv,
  caller: Caller,
  id: string,
  action: string,
  opts: RelayOptions = {},
): Promise<Response> {
  if (caller.kind !== "owner") return forbidden();
  const adapter = knownAdapter(env, id);
  if (adapter instanceof Response) return adapter;
  if (!(ADAPTER_ACTIONS as readonly string[]).includes(action)) return notFound();
  const blocked = await forgetBlock(env, adapter.id);
  if (blocked) return blocked;
  const body = await ownerBody(req);
  if (body instanceof Response) return body;
  const forward = (headers: Record<string, string> = {}) =>
    callAdapter(env.adapterTransport, adapter.id, adapterRequest(`/actions/${action}`, req, body, headers), opts.timeoutMs);
  if (action === "remove") {
    // The owner's way out when the adapter can't answer is its own explicit
    // request: `server_only: true` with the adapter's name typed as confirm.
    // The server forgets the adapter on its own and never forwards it, so a
    // server-only consent can't run the adapter's full removal. A plain
    // confirm is only forwarded, whatever the adapter answers: it never turns
    // into a server-only removal behind the owner's back. Tasks and lists
    // stay; the adapter's own copy of its credential and settings isn't
    // reached, and the credential no longer opens anything.
    const asked = ownerObject(body);
    if (asked && Object.hasOwn(asked, "server_only") && typeof asked.server_only !== "boolean") {
      return json({ error: "invalid_request" }, 422);
    }
    if (asked?.server_only === true) {
      if (asked.confirm !== adapter.name) return json({ error: "confirmation_mismatch" }, 422);
      await ownerIndex(env).deleteAdapter(adapter.id);
      log.warn("adapter_removed_server_only", { adapter: adapter.id });
      return json({ removed: "server_only" });
    }
    return answer(await forward());
  }
  if (action !== "enable") return answer(await forward());

  // enable: only from off or error, moved to enabling in one step so two
  // enables at once can't both hand over a credential. The new credential
  // reaches the adapter on this one call and is committed only once the
  // adapter took it; otherwise the old one keeps working and the state goes
  // back, so the owner can try again.
  const index = ownerIndex(env);
  const begun = await index.beginAdapterEnable(adapter.id, ENABLE_STALE_MS);
  if (!begun.ok) return json({ error: "invalid_state", state: begun.state }, 409);
  let result: AdapterAnswer;
  let pendingHash: string;
  try {
    const minted = await index.mintAdapterCredential(adapter.id);
    pendingHash = minted.pendingHash;
    const token = minted.token;
    result = await forward({ [CREDENTIAL_HEADER]: token });
  } catch (e) {
    await index.abortAdapterEnable(adapter.id, begun.prior, begun.startedMs);
    throw e;
  }
  if (!saved(result)) {
    await index.abortAdapterEnable(adapter.id, begun.prior, begun.startedMs);
    return answer(result);
  }
  // Another enable took this one over as stale while the adapter answered:
  // the adapter's new credential goes unused, and the next enable repairs it.
  if (!(await index.commitAdapterEnable(adapter.id, pendingHash, begun.startedMs))) {
    return json({ error: "invalid_state", state: "enabling" }, 409);
  }
  return answer(result);
}

// The owner's body as a JSON object, or null.
function ownerObject(body: Uint8Array<ArrayBuffer> | null): Record<string, unknown> | null {
  if (!body) return null;
  try {
    const v = JSON.parse(new TextDecoder().decode(body)) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// GET /api/v1/adapters/{id}/settings.
export async function getAdapterSettings(env: AppEnv, caller: Caller, id: string): Promise<Response> {
  if (caller.kind !== "owner") return forbidden();
  const adapter = knownAdapter(env, id);
  if (adapter instanceof Response) return adapter;
  const blocked = await forgetBlock(env, adapter.id);
  if (blocked) return blocked;
  const result = await callAdapter(env.adapterTransport, adapter.id, adapterRequest("/settings", null, null));
  if (result.kind === "failed" || result.status !== 200) return answer(result);
  const body = result.body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) return answer(badResponse());
  const paths = listRefPaths((body as { schema?: unknown }).schema);
  if (paths === null) {
    log.warn("adapter_schema_unreadable", { adapter: adapter.id });
    return answer(badResponse());
  }
  const index = ownerIndex(env);
  await index.rememberAdapterListRefPaths(adapter.id, paths);
  const choices = await index.adapterListChoices();
  // A save of the owner's that never finished (the relay timed out after the
  // adapter saved) is settled here: the lists the form reports confirm the
  // owner's pending set, and add nothing outside it (the server never takes
  // its scope from the adapter).
  const reported = new Set<string>();
  for (const { value } of listRefValues((body as { values?: unknown }).values, paths)) {
    const ref = readListRef(value);
    if (ref?.kind === "sid") reported.add(ref.sid);
  }
  await index.repairAdapterScope(adapter.id, [...reported]);
  return json({ ...body, list_choices: choices });
}

// PUT /api/v1/adapters/{id}/settings.
export async function putAdapterSettings(req: Request, env: AppEnv, caller: Caller, rawId: string): Promise<Response> {
  if (caller.kind !== "owner") return forbidden();
  const adapter = knownAdapter(env, rawId);
  if (adapter instanceof Response) return adapter;
  const id = adapter.id;
  const blocked = await forgetBlock(env, id);
  if (blocked) return blocked;
  const bytes = await ownerBody(req);
  if (bytes instanceof Response) return bytes;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes ?? new Uint8Array()));
  } catch {
    return json({ error: "bad_json" }, 400);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return json({ error: "bad_settings" }, 400);

  // Which fields name lists is known only from the form the adapter last
  // served. Without one the page is out of date: it reloads.
  const index = ownerIndex(env);
  const paths = await index.adapterListRefPaths(id);
  if (paths === null) return json({ error: "stale_settings" }, 409);

  const choices = new Set((await index.adapterListChoices()).map((c) => c.sid));
  const refs = new Set<string>();
  const errors: { field: string; message: string }[] = [];
  for (const { field, value } of listRefValues((parsed as { values?: unknown }).values, paths)) {
    const ref = readListRef(value);
    if (ref === null) errors.push({ field, message: "Choose one of your lists, or a new list by name." });
    else if (ref.kind === "sid" && !choices.has(ref.sid)) errors.push({ field, message: "Choose one of your lists." });
    else if (ref.kind === "sid") refs.add(ref.sid);
  }
  if (errors.length) return json({ error: "invalid_settings", errors }, 422);

  // The owner's removals apply before the adapter is asked, and stay whatever
  // it answers. Additions wait for the adapter to save (200 or 204) and are
  // dropped if a newer save of the owner's came first. Nothing the adapter
  // answers, rev included, chooses a list. A list the adapter created itself
  // stays in scope until the adapter deletes it.
  const save = await index.beginAdapterScopeUpdate(id, [...refs]);
  const result = await callAdapter(env.adapterTransport, id, adapterRequest("/settings", req, bytes));
  if (saved(result)) await index.confirmAdapterScopeUpdate(id, save);
  // The adapter answered but refused (409, 422, an unreadable answer): its
  // additions are dead. Only a 503 (unreachable or timed out) leaves the
  // outcome unknown, so only that keeps the set open for the next GET.
  else if (result.kind === "answer" || result.response.status !== 503) await index.refuseAdapterScopeUpdate(id, save);
  return answer(result);
}

// ADAPTERS, or the 500 that names it.
function configured(env: AppEnv): AdapterEntry[] | Response {
  try {
    return parseAdapters(env.ADAPTERS);
  } catch (e) {
    if (!(e instanceof AdaptersConfigError)) throw e;
    log.error("adapters_config_invalid", { error: e.message });
    return json({ error: "invalid_configuration", detail: e.message }, 500);
  }
}

function knownAdapter(env: AppEnv, id: string): AdapterEntry | Response {
  const known = configured(env);
  if (known instanceof Response) return known;
  return known.find((a) => a.id === id) ?? notFound();
}

// The owner's body: its bytes, null for none, or the 413.
async function ownerBody(req: Request): Promise<Uint8Array<ArrayBuffer> | null | Response> {
  const bytes = await readBytes(req, RELAY_REQUEST_MAX_BYTES);
  if (bytes === TOO_LARGE) return json({ error: "body_too_large", max: RELAY_REQUEST_MAX_BYTES }, 413);
  return bytes;
}

// The request the adapter gets: the owner's method and body, and of the
// owner's headers only Content-Type.
function adapterRequest(
  path: string,
  owner: Request | null,
  body: Uint8Array<ArrayBuffer> | null,
  extra: Record<string, string> = {},
  methodOverride?: string,
): Request {
  const headers = new Headers({ "x-potem-request-id": crypto.randomUUID(), ...extra });
  const type = owner?.headers.get("content-type");
  if (type) headers.set("content-type", type);
  const method = methodOverride ?? owner?.method ?? "GET";
  return new Request(`${ADAPTER_ORIGIN}${path}`, {
    method,
    headers,
    ...(body && body.byteLength > 0 && method !== "GET" ? { body } : {}),
  });
}

// Calls the adapter and reads its answer: a status the relay allows and a
// JSON body within bounds, or the failure to send the owner. `timeoutMs`
// bounds the call and the read together.
export async function callAdapter(
  transport: AdapterTransport | undefined,
  id: string,
  req: Request,
  timeoutMs = RELAY_TIMEOUT_MS,
): Promise<AdapterAnswer> {
  if (!transport) {
    log.warn("adapter_transport_missing", { adapter: id });
    return unavailable();
  }
  // Aborted at the deadline, so a late call stops and its body is released.
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  const sent = new Request(req, { signal: abort.signal });
  const reading = (async () => readAnswer(id, await transport(id, sent)))();
  // A call that loses the race still settles later; nothing waits for it.
  reading.catch(() => undefined);
  try {
    const result = await Promise.race([reading, timeout]);
    if (result === "timeout") {
      log.warn("adapter_timeout", { adapter: id, ms: timeoutMs });
      abort.abort();
      return unavailable();
    }
    return result;
  } catch (e) {
    log.warn("adapter_unreachable", { adapter: id, error: e instanceof Error ? e.message : String(e) });
    return unavailable();
  } finally {
    clearTimeout(timer);
  }
}

async function readAnswer(id: string, res: Response): Promise<AdapterAnswer> {
  const refuse = (reason: string): AdapterAnswer => {
    log.warn("adapter_bad_response", { adapter: id, status: res.status, reason });
    res.body?.cancel().catch(() => undefined);
    return badResponse();
  };
  if (!RELAYED_STATUSES.has(res.status)) return refuse("status");
  // An adapter has no session of the owner's to set.
  if (res.headers.has("set-cookie")) return refuse("set-cookie");
  if (res.status === 204) {
    res.body?.cancel().catch(() => undefined);
    return { kind: "answer", status: 204, body: null };
  }
  const bytes = await readBytes(res, RELAY_RESPONSE_MAX_BYTES);
  if (bytes === TOO_LARGE) return refuse("too_large");
  if (bytes === null || bytes.byteLength === 0) return refuse("empty");
  try {
    return { kind: "answer", status: res.status, body: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return refuse("not_json");
  }
}

// The owner's answer, built new: the adapter's status and body, and only the
// server's own headers (Content-Type and, as on every /api/v1 answer,
// Cache-Control: no-store).
function answer(result: AdapterAnswer): Response {
  if (result.kind === "failed") return result.response;
  if (result.status === 204) return noContent();
  return json(result.body, result.status);
}
