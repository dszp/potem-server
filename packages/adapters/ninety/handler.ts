// The Ninety adapter as a host runs it (plan Task 18): `relay`, the settings
// and actions the server forwards from the owner's apps (SYNC-API section
// 5.8), and `tick`, which the host calls every minute.
//
// relay has no header check: only the host's transport reaches it (a service
// binding entrypoint on Cloudflare, an in-process call on Node), and the
// server builds every request it sends. It answers only the statuses the
// server relays (200, 409, 422); anything it can't route is 404, which the
// server reports as a bad answer.
//
// One thing at a time. A tick and the owner's actions and settings saves run
// one after another, through one promise chain per adapter instance, so an
// action can't land in the middle of a pass (a Durable Object's input gate
// doesn't cover awaits on outgoing calls, so it isn't enough on its own).
// That covers one process only: keeping a second process from running the
// same adapter is each host's job (Tasks 19 and 20). An action that can't
// start within ACTION_WAIT_MS answers 409 busy, and one whose request was
// given up while it waited doesn't run: the server stops waiting after 10
// seconds, and an enable or a save applied after that would hold a
// credential or settings the server never committed. A save that carries a
// token checks again after Ninety has answered, just before it commits. This
// relies on the host handing relay the server's own abort as req.signal: the
// Cloudflare host does through a service binding and its Durable Object when
// the Worker sets enable_request_signal (workers/adapter-ninety).

import { toBase64Url } from "../base64url";
import { openSecret, type KeyPair, type SealedSecret } from "../seal";
import { acceptToken, rememberIdentity, type Identity, type IdentityError } from "./identity";
import { heldDeletions, readRole } from "./gone";
import { ADAPTER } from "./ids";
import { plannedRecords } from "./outbound";
import {
  dryRunCompleted,
  localState,
  reconcileReport,
  removalProgress,
  removeStep,
  runAction,
  saveSettings,
  settingsContext,
  syncPass,
  type LifecycleAction,
} from "./lifecycle";
import { StaleSettings, UnreadableSecret, type AdapterDeps, type ListRef, type NinetySettings } from "./ports";
import type { NinetyTeam } from "@potem/ninety/types";
import { settingsSchema, validateSettings } from "./settings";
import { readTeams, rememberTeams, teamRows } from "./teams";
import { isExpired, passHeld, release, retrySoon, tokenNeeded } from "./token-hold";
import { newListKey } from "./inbound";

export interface NinetyAdapter {
  relay(req: Request): Promise<Response>;
  tick(now: Date): Promise<void>;
}

export interface NinetyAdapterOptions {
  // How long an owner's request waits for a tick in progress; tests shorten it.
  actionWaitMs?: number;
  // The shorter wait for a PUT /settings that carries a token, and the
  // deadline of each Ninety request it makes; tests shorten both.
  tokenWaitMs?: number;
  tokenCheckTimeoutMs?: number;
  tokenCheckTotalMs?: number;
  // How long from its arrival an owner's action may take before it answers
  // busy instead of starting something the server has stopped waiting for;
  // tests shorten it.
  actionBudgetMs?: number;
}

// Below the server's 10 s relay deadline (core api/adapters.ts RELAY_TIMEOUT_MS),
// leaving the action itself a few seconds.
const ACTION_WAIT_MS = 5_000;
// A PUT /settings that carries a token is bounded without the request's abort
// signal. The Node host carries it (the in-process transport passes the
// server's request, signal included); a Cloudflare service binding is not
// verified to. Worst case against
// the server's 10 s deadline: 1 s waiting for the chain + opening the token
// (local crypto, under 0.1 s) + the whole Ninety check capped at 5 s (it makes
// several requests, a list may take several pages, so each request is also
// capped at 3 s and a 429 retry's sleep falls inside that) + the commit (local
// storage, under 0.1 s) = about 6.2 s, leaving nearly 4 s of margin.
const TOKEN_WAIT_MS = 1_000;
const TOKEN_CHECK_TIMEOUT_MS = 3_000;
const TOKEN_CHECK_TOTAL_MS = 5_000;
// An owner's action, from its arrival: waiting for a tick (at most
// ACTION_WAIT_MS) and, for remove, reading the feed. Under the server's 10 s,
// with room for the answer to travel.
const ACTION_BUDGET_MS = 8_000;
// The longest one tick spends on removal; the next tick goes on from there.
const REMOVE_BUDGET_MS = 20_000;
// A tick a little early still runs a due pass, so a 5-minute poll on a
// 1-minute tick isn't pushed to 6 by the tick's own jitter.
const DUE_SLACK_MS = 10_000;
const LAST_PASS_META = "last_pass";
// "1" while the last pass ran out of its call budget (budget.ts): the next
// tick goes on at once instead of waiting out poll_minutes.
const MORE_META = "pass_more";
// "1" while the last pass ran out of budget and changed nothing: no number of
// ticks will finish the import at this budget (status.budget_too_small).
const TOO_SMALL_META = "budget_too_small";
// Named for Cloudflare, whose tail redaction covers header names that contain "token".
const CREDENTIAL_HEADER = "x-potem-adapter-token";
const ACTIONS: readonly LifecycleAction[] = ["enable", "pause", "resume", "test_token", "remove", "confirm_deletions"];
const EC = { name: "ECDH", namedCurve: "P-256" } as const;

type FieldError = { field: string; message: string };

interface LastPass {
  at: string;
  state: string;
  stopped: string | null;
  errors: number;
  // Scope list ids the pass refused to sync (inbound.ts). No reason is kept: the apps resolve names.
  blocked_lists: string[];
}

const withBlocked = (p: Partial<LastPass> & Omit<LastPass, "blocked_lists">): LastPass => ({ ...p, blocked_lists: p.blocked_lists ?? [] });

// Whether a PUT /settings body holds a sealed token; unreadable counts as no.
function carriesToken(text: string): boolean {
  try {
    const b = JSON.parse(text) as { sealed_secrets?: { token?: unknown } | null };
    return b?.sealed_secrets?.token !== undefined && b.sealed_secrets.token !== null;
  } catch {
    return false;
  }
}

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const invalid = (errors: FieldError[]) => answer(422, { error: "invalid_settings", errors });
const busy = () => answer(409, { error: "busy", retry: true });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// What the settings form shows for a token check that failed, by field.
const TOKEN_ERRORS: Record<IdentityError | "token_other_user", FieldError> = {
  token_refused: { field: "token", message: "Ninety refused this token." },
  identity_unknown: { field: "ninety_email", message: "No Ninety user has this email." },
  identity_mismatch: { field: "token", message: "This token's to-dos belong to another Ninety user than this email." },
  identity_unavailable: { field: "token", message: "Ninety didn't answer. Try again." },
  token_other_user: { field: "token", message: "This token is for another Ninety account. Remove the adapter to switch accounts." },
};

export function createNinetyAdapter(deps: AdapterDeps, o: NinetyAdapterOptions = {}): NinetyAdapter {
  const { store } = deps;
  const actionWaitMs = o.actionWaitMs ?? ACTION_WAIT_MS;
  const tokenWaitMs = Math.min(o.tokenWaitMs ?? TOKEN_WAIT_MS, actionWaitMs);
  const tokenCheckTimeoutMs = o.tokenCheckTimeoutMs ?? TOKEN_CHECK_TIMEOUT_MS;
  const tokenCheckTotalMs = o.tokenCheckTotalMs ?? TOKEN_CHECK_TOTAL_MS;
  const actionBudgetMs = o.actionBudgetMs ?? ACTION_BUDGET_MS;

  // --- one thing at a time ------------------------------------------------------

  // Settles when the last holder releases; never rejects.
  let chain: Promise<void> = Promise.resolve();

  // Runs `fn` once everything queued before it has finished. With `waitMs`,
  // gives up (null) when that takes longer, or when `signal` is aborted by
  // then; a waiter that gave up keeps its place, so the order holds.
  async function exclusive<T>(fn: () => Promise<T>, wait?: { ms: number; signal?: AbortSignal }): Promise<T | null> {
    const prev = chain;
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    chain = prev.then(() => mine);
    if (wait) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<false>((r) => (timer = setTimeout(() => r(false), wait.ms)));
      const ready = await Promise.race([prev.then(() => true), late]);
      clearTimeout(timer);
      if (!ready || wait.signal?.aborted) {
        void prev.then(release);
        return null;
      }
    } else {
      await prev;
    }
    try {
      return await fn();
    } finally {
      release();
    }
  }

  // --- keys -----------------------------------------------------------------------

  // The key pair apps seal secrets to, made on first use and kept with the
  // secrets (sealed at rest by the store), so a removal's wipe takes it too.
  // Read from the store each time, never cached: a key held here would
  // outlive that wipe. Two first reads at once make one key; across
  // processes that is the host's single-instance rule.
  let making: Promise<string> | null = null;
  async function makeKey(): Promise<string> {
    // Again inside: a read that found none may have lost the race to one
    // that has finished making it.
    const had = await store.getSecret("private_key");
    if (had) return had;
    const pair = (await crypto.subtle.generateKey(EC, true, ["deriveBits"])) as unknown as KeyPair;
    const raw = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
    await store.putSecret("private_key", raw);
    return raw;
  }
  async function keys(): Promise<{ priv: CryptoKey; pubRaw: Uint8Array }> {
    let raw = await store.getSecret("private_key");
    if (!raw) {
      making ??= makeKey().finally(() => (making = null));
      raw = await making;
    }
    // The DOM and Workers types disagree on JsonWebKey; these are the fields used.
    const jwk = JSON.parse(raw) as { kty: string; crv: string; x: string; y: string; d: string };
    const priv = await crypto.subtle.importKey("jwk", jwk, EC, false, ["deriveBits"]);
    const pub = await crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, EC, true, []);
    return { priv, pubRaw: new Uint8Array((await crypto.subtle.exportKey("raw", pub)) as ArrayBuffer) };
  }

  // --- settings -------------------------------------------------------------------

  async function readForm(): Promise<Response> {
    const state = await localState(store);
    // No key is made while removing: the removal's wipe would only take it
    // again, and no secret is accepted then (PUT is refused). Off still makes
    // one, since the first token is pasted before the first enable, and a
    // wiped adapter is indistinguishable from a new one.
    // A secret that can't be opened (another ADAPTER_SEAL_KEY, a damaged
    // row) reads as unset, flagged so the app can say why; the owner can
    // still paste a token over it, or remove the adapter.
    let unreadable = false;
    const orNull = async <T,>(read: () => Promise<T | null>): Promise<T | null> => {
      try {
        return await read();
      } catch (e) {
        if (!(e instanceof UnreadableSecret)) throw e;
        unreadable = true;
        return null;
      }
    };
    const [{ settings, rev }, token, sealing] = await Promise.all([
      store.getSettings(),
      orNull(() => store.getSecret("token")),
      state === "removing" ? null : orNull(keys),
    ]);
    const raw = await store.getMeta(LAST_PASS_META);
    const status = {
      state,
      writes: settings.writes,
      dry_run_completed: await dryRunCompleted(store),
      token_expires: settings.token_expires,
      // A pass stored before blocked_lists existed has none.
      last_pass: raw ? withBlocked(JSON.parse(raw) as Partial<LastPass> & Omit<LastPass, "blocked_lists">) : null,
      removal: await removalProgress(store),
      role: await readRole(store),
      secrets_unreadable: unreadable,
      budget_too_small: (await store.getMeta(TOO_SMALL_META)) === "1",
      pending_deletions: await heldDeletions(store),
      planned_writes: settings.writes === "dry_run" ? await plannedRecords(store) : null,
      token_needed: await tokenNeeded(store, settings.token_expires, deps.now()),
    };
    const seen = await readTeams(store);
    return answer(200, {
      schema: settingsSchema(teamRows(seen, Object.keys(settings.teams)), seen !== null),
      // The token only as whether one is stored; list refs as stored, except a
      // { new } list the adapter has made, shown as that list (the server adds
      // the owner's list names as list_choices).
      values: { ...(await madeListsAsSids(settings)), token: { set: token !== null, expires: settings.token_expires } },
      public_key: sealing ? toBase64Url(sealing.pubRaw) : null,
      status,
      rev,
    });
  }

  // Each { new: name } the adapter has made, as the made list's sid, so the
  // form shows the list and a save sends the sid.
  async function madeListsAsSids(s: NinetySettings): Promise<NinetySettings> {
    const made = async (r: ListRef | null): Promise<ListRef | null> => {
      if (r === null || typeof r === "string") return r;
      const raw = await store.getMeta(newListKey(r.new));
      const m = raw ? (JSON.parse(raw) as { sid: string | null; made: boolean }) : null;
      return m?.made && m.sid ? m.sid : r;
    };
    const teams: NinetySettings["teams"] = {};
    for (const [id, t] of Object.entries(s.teams)) teams[id] = { ...t, todos: await made(t.todos), rocks: await made(t.rocks) };
    return { ...s, personal: { todos: await made(s.personal.todos) }, teams, unmapped_teams: await made(s.unmapped_teams) };
  }

  async function saveForm(body: unknown, signal?: AbortSignal): Promise<Response> {
    if (!isObject(body)) return invalid([{ field: "", message: "Settings must be an object." }]);
    if ((await localState(store)) === "removing") return answer(409, { error: "invalid_state", state: "removing" });
    const { rev } = await store.getSettings();
    // Checked before anything is opened: a secret sealed for a stale form
    // wouldn't open anyway, and the owner must reload first.
    if (body.rev !== rev) return answer(409, { error: "stale_settings" });
    // Always the store's writes and dry run, never the request's.
    const checked = validateSettings(body.values, await settingsContext(store));
    const errors = "errors" in checked ? [...checked.errors] : [];

    let token: string | null = null;
    const secrets = body.sealed_secrets;
    if (secrets !== undefined && secrets !== null) {
      if (!isObject(secrets)) errors.push({ field: "sealed_secrets", message: "Expected an object." });
      else {
        for (const k of Object.keys(secrets)) if (k !== "token") errors.push({ field: k, message: "Unknown secret." });
        if (secrets.token !== undefined && secrets.token !== null) {
          try {
            const { priv, pubRaw } = await keys();
            token = await openSecret(priv, pubRaw, ADAPTER, "token", rev, secrets.token as SealedSecret);
          } catch {
            errors.push({ field: "token", message: "The token couldn't be read. Reload the settings and paste it again." });
          }
        }
      }
    }
    if (errors.length || !("ok" in checked)) return invalid(errors);
    const settings = checked.ok;

    let identity: Identity | null = null;
    let seenTeams: NinetyTeam[] | null = null;
    if (token !== null) {
      if (token.trim() === "") return invalid([{ field: "token", message: "Paste a Ninety API token." }]);
      // The old date would hold the new token at once.
      if (isExpired(settings.token_expires, deps.now())) return invalid([{ field: "token_expires", message: "Enter the new token's expiry date." }]);
      // A new token must be the owner's, by the email these settings give.
      // The whole check, not only each request, has a deadline.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<{ error: "identity_unavailable" }>((r) => (timer = setTimeout(() => r({ error: "identity_unavailable" }), tokenCheckTotalMs)));
      // The same abort goes to the client: a check that loses the race stops
      // paging Ninety instead of running on in the background.
      const cancel = new AbortController();
      const checking = acceptToken(deps.ninety(token, { timeoutMs: tokenCheckTimeoutMs, signal: cancel.signal }), store, settings.ninety_email);
      checking.catch(() => undefined);
      const found = await Promise.race([checking, late]).finally(() => {
        clearTimeout(timer);
        cancel.abort();
      });
      if ("error" in found) {
        const e = TOKEN_ERRORS[found.error];
        return invalid([settings.ninety_email === "" && e.field === "ninety_email" ? { field: "ninety_email", message: "Enter the email you sign in to Ninety with." } : e]);
      }
      identity = found.identity;
      seenTeams = found.teams;
      // Ninety's answer can take seconds, and the server gives up after 10:
      // a save applied after that would leave the adapter holding settings
      // and a token the server never committed.
      if (signal?.aborted) return busy();
    }
    let next: number;
    try {
      next = await saveSettings(store, settings, rev);
    } catch (e) {
      if (e instanceof StaleSettings) return answer(409, { error: "stale_settings" });
      throw e;
    }
    // After the save, so a save refused as stale stores neither. A crash
    // between them loses only the pasted token; the tick's identity check
    // stores the identity again from the token it then has.
    if (identity) await rememberIdentity(store, identity);
    // A new token ends a hold; any other save asks for another try at once.
    if (token !== null) await release(store);
    else await retrySoon(store);
    if (seenTeams) await rememberTeams(store, seenTeams, deps.now());
    if (token !== null) await store.putSecret("token", token);
    return answer(200, { rev: next });
  }

  // --- actions --------------------------------------------------------------------

  async function action(a: string, req: Request, text: string, deadline: number): Promise<Response> {
    if (!(ACTIONS as readonly string[]).includes(a)) return answer(422, { error: "unknown_action" });
    let body: unknown = {};
    if (text.trim() !== "") {
      try {
        body = JSON.parse(text);
      } catch {
        return answer(422, { error: "bad_json" });
      }
    }
    // Enable's one-time hand-over of a new credential; no other action takes one.
    const credential = a === "enable" ? (req.headers.get(CREDENTIAL_HEADER) ?? undefined) : undefined;
    const r = await runAction(a as LifecycleAction, body, deps, { ...(credential ? { credential } : {}), deadline, signal: req.signal });
    return answer(r.status, r.body);
  }

  // --- forget ---------------------------------------------------------------------

  // The server's identity change (the owner of the index is someone else now):
  // wipes the adapter's whole store, the Ninety token and everything synced
  // under it. Reached only through the relay's transport, by a request the
  // server builds itself; no owner route names it (the server's action list is
  // closed). It calls neither Potem nor Ninety: the server's rows are already
  // gone. It waits for a pass in progress, which would otherwise write into the
  // wiped store, and is busy when it can't start in time.
  async function forget(req: Request): Promise<Response> {
    const done = await exclusive(
      async () => {
        await store.wipe();
        return answer(200, { forgotten: true });
      },
      { ms: actionWaitMs, signal: req.signal },
    );
    return done ?? busy();
  }

  // --- the tick -------------------------------------------------------------------

  async function pass(d: AdapterDeps, now: Date): Promise<void> {
    let last: LastPass = { at: now.toISOString(), state: "error", stopped: "exception", errors: 0, blocked_lists: [] };
    let more = false;
    let progressed = true;
    try {
      const r = await syncPass(d);
      last = { at: now.toISOString(), state: r.state, stopped: r.stopped ?? null, errors: (r.inbound?.errors.length ?? 0) + (r.outbound?.errors.length ?? 0), blocked_lists: r.inbound?.blocked_lists ?? [] };
      progressed = r.progressed !== false;
      more = [...(r.inbound?.errors ?? []), ...(r.outbound?.errors ?? [])].includes("budget_exhausted");
    } finally {
      await store.putMeta(LAST_PASS_META, JSON.stringify(last));
      await store.putMeta(MORE_META, more ? "1" : "");
      await store.putMeta(TOO_SMALL_META, more && !progressed ? "1" : "");
    }
  }

  async function due(now: Date): Promise<boolean> {
    const raw = await store.getMeta(LAST_PASS_META);
    if (!raw || (await store.getMeta(MORE_META)) === "1") return true;
    const { poll_minutes } = (await store.getSettings()).settings;
    return now.getTime() - Date.parse((JSON.parse(raw) as LastPass).at) >= poll_minutes * 60_000 - DUE_SLACK_MS;
  }

  async function runTick(now: Date): Promise<void> {
    const d: AdapterDeps = { ...deps, now: () => now };
    const state = await localState(store);
    if (state === "removing") {
      // The budget runs on the host's clock, which moves while the steps run.
      const start = deps.now().getTime();
      while ((await removeStep(d)) === "more" && deps.now().getTime() - start < REMOVE_BUDGET_MS);
      return;
    }
    // enabling: every tick until a clean pass makes it active (syncPass).
    // A token on hold (token-hold.ts) waits without calling Ninety.
    if (state === "enabling" || (state === "active" && (await due(now)) && !(await passHeld(store, (await store.getSettings()).settings.token_expires, now)))) await pass(d, now);
    // Every state but off and removing (reconcileReport skips those): a
    // report the server refused or never got, and in error a token warning
    // not yet sent.
    await reconcileReport(d);
  }

  let ticking = false;

  return {
    async relay(req) {
      const path = new URL(req.url).pathname;
      if (path === "/settings" && req.method === "GET") return readForm();
      if (path === "/forget" && req.method === "POST") return forget(req);
      const owner = path === "/settings" && req.method === "PUT" ? "settings" : path.startsWith("/actions/") && req.method === "POST" ? "action" : null;
      if (!owner) return answer(404, { error: "not_found" });
      const deadline = Date.now() + actionBudgetMs;
      const text = await req.text();
      // A save that carries a token waits less (see TOKEN_WAIT_MS).
      const waitMs = owner === "settings" && carriesToken(text) ? tokenWaitMs : actionWaitMs;
      const r = await exclusive(
        async () => {
          if (owner === "action") return action(path.slice("/actions/".length), req, text, deadline);
          let body: unknown;
          try {
            body = JSON.parse(text);
          } catch {
            return invalid([{ field: "", message: "Settings must be JSON." }]);
          }
          return saveForm(body, req.signal);
        },
        { ms: waitMs, signal: req.signal },
      );
      return r ?? busy();
    },

    async tick(now) {
      // A tick still running when the next one comes: the next one is skipped.
      if (ticking) return;
      ticking = true;
      try {
        await exclusive(() => runTick(now));
      } finally {
        ticking = false;
      }
    },
  };
}

