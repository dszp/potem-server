// The adapter's lifecycle (spec "Pause, resume and removal", "Status and
// failures"; plan Task 17): the owner's actions, one sync pass (inbound, then
// outbound), removal in resumable steps, token warnings, and saving settings
// so that a dry run means what it says.
//
// The adapter's state lives in meta (STATE_META); "off" when unset. It is
// reported to the server (PUT /adapter/self) when it or synced_fields change,
// never as `enabling` (the server's enable owns that).
//
// A 401 from Potem on the adapter's credential (CredentialRevoked: the owner
// removed the adapter on the server alone, or replaced the credential) stops
// the pass and sets state error. It never retries in a loop and never wipes:
// only removal reached by the owner's remove action wipes the adapter.
//
// Removal never calls Ninety. The owner's remove first answers a preview (no
// confirm), then with `confirm` equal to the adapter's name sets removing,
// flags every snapshot deleted_by_adapter (so outbound plans nothing for what
// it deletes) and stores the plan: the owned tasks (task_source, as the feed's
// `source` shows it: a step goes with its task, never on its own) and the
// lists the adapter made. removeStep then deletes them 25 at a time under
// fixed mutation ids, saving its place in REMOVE_CURSOR_META, so a crash
// resends the same batch (answered `duplicate`) and goes on. The server
// refuses a list that isn't the adapter's, is excluded or isn't empty; that
// list stays. Last, PUT /adapter/self { removed: true } (after the tasks: the
// server's deleteAdapter drops the ownership rows and leaves the tasks), then
// store.wipe().

import { NinetyError } from "@potem/ninety/client";
import { sha256Hex } from "../sha256";
import { FEED_META, type Mirror } from "./feed";
import { confirmDeletions, heldDeletions } from "./gone";
import { IDENTITY_META } from "./identity";
import { ADAPTER, INSTALL_ID_META, STATE_META } from "./ids";
import { CREATED_LISTS_META, newListKey, syncInbound, type InboundReport } from "./inbound";
import { refreshTeams } from "./teams";
import { daysLeft, hold, isExpired, release, readHold } from "./token-hold";
import { DRY_RUN_DONE_META, syncOutbound, WRITES_GEN_META, writesGen, type OutboundResult } from "./outbound";
import { BudgetExhausted, budgetedPotem, CallBudget, DEFAULT_BUDGET } from "./budget";
import { UnreadableSecret, type NinetyFactory, type AdapterDeps, type AdapterStateName, type AdapterStore, type ListRef, type Mutation, type NinetySettings, type PotemApi, type SecretName, type Writes } from "./ports";
import { CredentialRevoked, PotemError } from "./potem-api";
import { errorCode, outcome } from "./results";

export type LifecycleAction = "enable" | "pause" | "resume" | "test_token" | "remove" | "confirm_deletions";

export const DEFAULT_NAME = "Ninety.io";
const REMOVE_PLAN_META = "remove_plan";
export const REMOVE_CURSOR_META = "remove_cursor";
const REPORTED_META = "reported";
const REMOVE_BATCH = 25;
// The longest one removal plan spends paging the feed in a tick.
const PLAN_BUDGET_MS = 20_000;
// Each warning task's own mark: a task the owner deleted keeps its mark on
// the server, so a new warning task needs another.
const warningMark = (sid: string) => `${ADAPTER}:warning-token-${sid.slice(0, 8)}`;

type Answer = { status: number; body: unknown };
const ok = (body: unknown): Answer => ({ status: 200, body });
const invalidState = (state: AdapterStateName): Answer => ({ status: 409, body: { error: "invalid_state", state } });

// --- state ----------------------------------------------------------------------

// core's ADAPTER_STATES; packages/adapters takes only types from core.
const STATES: readonly AdapterStateName[] = ["off", "enabling", "active", "paused", "error", "removing"];
const isAdapterStateName = (v: unknown): v is AdapterStateName => typeof v === "string" && (STATES as readonly string[]).includes(v);

export async function localState(store: AdapterStore): Promise<AdapterStateName> {
  const v = await store.getMeta(STATE_META);
  return isAdapterStateName(v) ? v : "off";
}

async function setState(store: AdapterStore, s: AdapterStateName): Promise<void> {
  await store.putMeta(STATE_META, s);
}

// The task fields the server marks as kept in step: only fields actually sent.
function syncedFields(w: Writes): string[] {
  if (!Array.isArray(w)) return [];
  const out: string[] = [];
  if (w.includes("title")) out.push("title");
  if (w.includes("body")) out.push("body");
  if (w.includes("due")) out.push("due");
  if (w.includes("completed")) out.push("status");
  return out;
}

// The last report the server took, so an unchanged one isn't sent each tick.
// Forgotten whenever the server's view may have moved without a report from
// here: an enable (the server's leaves it enabling until the adapter reports)
// and a revoked credential (the server dropped the adapter's state).
async function forgetReport(store: AdapterStore): Promise<void> {
  await store.putMeta(REPORTED_META, "");
}

// The server answered 401 to the adapter's credential: it no longer holds the
// adapter, or holds it under a newer credential. The Ninety token goes too,
// so a later enable can't take up the old token again (it may be a previous
// owner's, when the server told this adapter nothing: an identity change
// wipes the server's rows and relays a forget that can fail). The owner pastes
// a token and saves before enabling. Snapshots and the confirmed identity
// stay: removal needs them, and a token of another account is still refused.
async function dropToken(store: AdapterStore): Promise<void> {
  await forgetReport(store);
  await store.deleteSecret("token");
}

// Tells the server the state and synced fields when they changed since the
// last report. A refusal (409 invalid_state while the owner's enable runs, or
// any other) is not an error: reconcileReport sends it again at the next
// tick. A revoked credential is the caller's.
async function report(d: AdapterDeps, potem: PotemApi, state: AdapterStateName): Promise<void> {
  if (state === "enabling") return;
  const { settings } = await d.store.getSettings();
  const s = { state, synced_fields: syncedFields(settings.writes), problem: await problemCode(d.store) };
  const key = JSON.stringify(s);
  if ((await d.store.getMeta(REPORTED_META)) === key) return;
  try {
    await potem.reportSelf(s);
    await d.store.putMeta(REPORTED_META, key);
  } catch (e) {
    if (!(e instanceof PotemError)) throw e;
    d.log(e.status === 409 ? "report_self_deferred" : "report_self_refused", { state, status: e.status, code: e.code });
  }
}

// Set when the last pass ran out of its call budget and changed nothing
// (status.budget_too_small); written by the handler after each pass.
export const TOO_SMALL_META = "budget_too_small";

// What needs the owner while the adapter stays in its state, for the apps'
// bar (SYNC-API 5.8 `problem`): the token first, since nothing syncs without it.
async function problemCode(store: AdapterStore): Promise<string | null> {
  const h = await readHold(store);
  if (h) return h.reason === "expired" ? "token_expired" : "token_refused";
  if ((await heldDeletions(store)) !== null) return "deletions_held";
  if ((await store.getMeta(TOO_SMALL_META)) === "1") return "budget_too_small";
  return null;
}

// A secret the store can't open counts as absent where the caller can go on
// without it (the owner removing the adapter, a report that has no one to go
// to); callers that need the value handle UnreadableSecret themselves.
export async function secretOrNull(store: AdapterStore, name: SecretName): Promise<string | null> {
  try {
    return await store.getSecret(name);
  } catch (e) {
    if (e instanceof UnreadableSecret) return null;
    throw e;
  }
}

// What the tick runs in every state but off and removing (Task 18): sends a
// report the server refused or never got, and, in error, a token warning not
// yet sent.
export async function reconcileReport(d: AdapterDeps): Promise<void> {
  const state = await localState(d.store);
  if (state === "off" || state === "removing") return;
  const credential = await secretOrNull(d.store, "credential");
  if (!credential) return;
  const potem = d.potem(credential);
  try {
    await retryWarnings(d, potem);
    await resolveWarning(d, potem);
    await report(d, potem, state);
  } catch (e) {
    if (e instanceof CredentialRevoked) {
      await dropToken(d.store);
      d.log("credential_revoked", { during: "reconcile" });
    } else if (e instanceof PotemError) {
      d.log("reconcile_failed", { status: e.status, code: e.code });
    } else {
      throw e;
    }
  }
}

// From an action: a failed report changes nothing the owner asked for.
async function reportQuietly(d: AdapterDeps, state: AdapterStateName): Promise<void> {
  const credential = await secretOrNull(d.store, "credential");
  if (!credential) return;
  try {
    await report(d, d.potem(credential), state);
  } catch (e) {
    if (!(e instanceof CredentialRevoked)) throw e;
    await dropToken(d.store);
    d.log("credential_revoked", { during: "report" });
  }
}

// --- settings -------------------------------------------------------------------

const writesKey = (w: Writes) => JSON.stringify(Array.isArray(w) ? [...w].sort() : w);

// Saves settings (throws StaleSettings). A change to `writes` starts a new
// writes generation, which drops any completed dry run. The dry run is
// dropped before the save, so a save refused as stale, or a crash, only asks
// for another dry run. The generation moves only after the save: a new one
// makes outbound re-take every enabled field's baseline, which would drop an
// owner edit not yet sent if the save didn't happen. A crash between the save
// and the bump still reads as a change, since outbound also compares writes
// itself (outbound.ts SEEN_META).
export async function saveSettings(store: AdapterStore, s: NinetySettings, rev: number): Promise<number> {
  const { settings: current } = await store.getSettings();
  const changed = writesKey(current.writes) !== writesKey(s.writes);
  // Cleared before the save so a crash after it can't leave the old dry run
  // counting for new writes; put back if the save is refused, since writes and
  // the generation are then unchanged and a cursor pass would never re-earn it.
  const prevDone = changed ? await store.getMeta(DRY_RUN_DONE_META) : null;
  if (changed) await store.putMeta(DRY_RUN_DONE_META, "");
  let next: number;
  try {
    next = await store.putSettings(s, rev);
  } catch (e) {
    // Only over the "" written above: a pass that finished meanwhile wrote the
    // unchanged generation, which still counts.
    if (changed && (await store.getMeta(DRY_RUN_DONE_META)) === "") await store.putMeta(DRY_RUN_DONE_META, prevDone ?? "");
    throw e;
  }
  if (changed) await store.putMeta(WRITES_GEN_META, String((await writesGen(store)) + 1));
  return next;
}

// A dry run finished a full pass since writes last changed, and writes is still dry_run.
export async function dryRunCompleted(store: AdapterStore): Promise<boolean> {
  const { settings } = await store.getSettings();
  if (settings.writes !== "dry_run") return false;
  return (await store.getMeta(DRY_RUN_DONE_META)) === String(await writesGen(store));
}

// validateSettings' context, from the store only: never from a request body.
export async function settingsContext(store: AdapterStore): Promise<{ dryRunCompleted: boolean; currentWrites: Writes }> {
  return { dryRunCompleted: await dryRunCompleted(store), currentWrites: (await store.getSettings()).settings.writes };
}

// --- the sync pass --------------------------------------------------------------

// Inbound errors that don't keep an enable from finishing: each describes the
// server, not the pass, and can last for good.
const NON_BLOCKING: ReadonlySet<string> = new Set(["sub_resources_unavailable", "backfill_failing"]);

// ran false: the state doesn't sync (paused, error, off, removing).
export interface SyncPassResult {
  ran: boolean;
  state: AdapterStateName;
  inbound?: InboundReport;
  outbound?: OutboundResult;
  // Whether the pass changed anything: the feed cursor, a task or a snapshot,
  // or a write to Ninety. A pass cut off by its budget that got nowhere means
  // the budget is too small for this account (handler.ts reports it).
  progressed?: boolean;
  // Why the pass stopped; the adapter is then in state error.
  stopped?: InboundReport["stopped"] | OutboundResult["stopped"] | "not_configured" | "secrets_unreadable" | "token_expired";
}

// One pass while active or enabling: inbound, then outbound, then the
// token-expiry warning and the report to the server. A token that is expired
// or refused holds an active adapter (token-hold.ts): it stays active, warns,
// and calls Ninety again only as the hold allows. Anything else that stops it
// (or a token problem while enabling) leaves the adapter in error, and
// nothing runs again until the owner acts.
export async function syncPass(d: AdapterDeps): Promise<SyncPassResult> {
  const { store } = d;
  const state = await localState(store);
  if (state !== "active" && state !== "enabling") return { ran: false, state };
  // A secret that can't be opened (another ADAPTER_SEAL_KEY, a damaged row)
  // stops the pass like a missing one, but with its own name: no retry can
  // fix it, and the owner sees it in the settings (secrets_unreadable).
  let credential: string | null;
  let token: string | null;
  try {
    credential = await store.getSecret("credential");
    token = await store.getSecret("token");
  } catch (e) {
    if (!(e instanceof UnreadableSecret)) throw e;
    await setState(store, "error");
    d.log("secrets_unreadable", { secret: e.secret });
    return { ran: true, state: "error", stopped: "secrets_unreadable" };
  }
  if (!credential || !token) {
    await setState(store, "error");
    return { ran: true, state: "error", stopped: "not_configured" };
  }
  const potem = d.potem(credential);
  const now = d.now();
  // An expiry date that has begun: no call to Ninety at all.
  const { token_expires } = (await store.getSettings()).settings;
  if (state === "active" && isExpired(token_expires, now)) {
    await hold(store, "expired", now);
    return held(d, potem, "token_expired", {});
  }
  // One tick's share of calls (budget.ts). The pass works on `capped`;
  // the closing report and warning use the plain `potem`, kept in reserve.
  const feedBefore = await store.getMeta(FEED_META);
  const budget = new CallBudget(d.budget ?? DEFAULT_BUDGET);
  const capped = budgetedPotem(potem, budget);
  const ninety: NinetyFactory = (t, o) => d.ninety(t, { ...o, beforeRequest: () => budget.spendNinety() });
  // The form's team names, at most hourly; a failed read changes nothing.
  await refreshTeams(store, ninety(token), now);
  const inbound = await syncInbound({ potem: capped, ninety: ninety(token), store, now });
  for (const o of inbound.overwritten) {
    const [snapshot, field] = o.split(":");
    d.log("inbound_overwrote_owner_edit", { snapshot, field });
  }
  if (inbound.stopped === "token_refused" && state === "active") return refused(d, potem, now, { inbound });
  if (inbound.stopped) return stop(d, potem, token, inbound.stopped, { inbound });
  // Inbound runs first, so a field both sides changed takes Ninety's value
  // there (reported as overwritten); outbound sees a conflict only when
  // Ninety changed between the two reads.
  const outbound = await syncOutbound({ store, potem: capped, ninety, token, now, log: d.log });
  if (outbound.stopped === "token_refused" && state === "active") return refused(d, potem, now, { inbound, outbound });
  if (outbound.stopped) return stop(d, potem, token, outbound.stopped, { inbound, outbound });
  // Ninety took the token: a refusal before this one is over.
  await release(store);
  // The first clean pass after an enable makes the adapter active: the
  // server's enable leaves it enabling until this report. A pass with any
  // error, or without a confirmed identity, leaves it enabling, and the next
  // tick tries again.
  const clean = inbound.errors.every((e) => NON_BLOCKING.has(e)) && outbound.errors.length === 0 && Boolean(await store.getMeta(IDENTITY_META));
  const next: AdapterStateName = state === "enabling" && clean ? "active" : state;
  if (next !== state) await setState(store, next);
  try {
    await warnExpiry(d, potem, now);
    await report(d, potem, next);
  } catch (e) {
    if (e instanceof CredentialRevoked) return stop(d, potem, token, "credential_revoked", { inbound, outbound });
    if (!(e instanceof PotemError)) throw e;
    // The warning is sent again at the next pass; the report by reconcileReport.
    d.log("pass_report_failed", { status: e.status, code: e.code });
  }
  const moved = inbound.created + inbound.updated + inbound.adopted + inbound.moved + inbound.repaired + inbound.released + inbound.owner_deleted + inbound.deleted + outbound.sent;
  const progressed = moved > 0 || (await store.getMeta(FEED_META)) !== feedBefore;
  return { ran: true, state: next, inbound, outbound, progressed };
}

async function refused(d: AdapterDeps, potem: PotemApi, now: Date, parts: { inbound?: InboundReport; outbound?: OutboundResult }): Promise<SyncPassResult> {
  const h = await hold(d.store, "refused", now);
  return held(d, potem, "token_refused", parts, h.since);
}

// An active adapter on hold: it warns and reports, and stays active.
async function held(
  d: AdapterDeps,
  potem: PotemApi,
  why: "token_expired" | "token_refused",
  parts: { inbound?: InboundReport; outbound?: OutboundResult },
  since?: string,
): Promise<SyncPassResult> {
  d.log("sync_held", { reason: why });
  try {
    if (why === "token_refused") await warnRefused(d, potem, since!);
    else await warnExpiry(d, potem, d.now());
    await report(d, potem, "active");
  } catch (e) {
    if (e instanceof CredentialRevoked) return stop(d, potem, "", "credential_revoked", parts);
    if (!(e instanceof PotemError)) throw e;
    // reconcileReport sends the warning again.
    d.log("held_report_failed", { status: e.status, code: e.code });
  }
  return { ran: true, state: "active", ...parts, stopped: why };
}

async function stop(
  d: AdapterDeps,
  potem: PotemApi,
  token: string,
  why: NonNullable<InboundReport["stopped"] | OutboundResult["stopped"]>,
  parts: { inbound?: InboundReport; outbound?: OutboundResult },
): Promise<SyncPassResult> {
  await setState(d.store, "error");
  d.log("sync_stopped", { reason: why });
  // The server no longer takes this credential: nothing more is sent to it.
  if (why === "credential_revoked") {
    await dropToken(d.store);
  } else {
    try {
      if (why === "token_refused") await warnRefused(d, potem, `enabling:${sha256Hex(token).slice(0, 16)}`);
      await report(d, potem, "error");
    } catch (e) {
      if (e instanceof CredentialRevoked) {
        await dropToken(d.store);
        d.log("credential_revoked", { during: "stop" });
      } else if (e instanceof PotemError) {
        // reconcileReport sends the warning and the report later.
        d.log("stop_report_failed", { status: e.status, code: e.code });
      } else {
        throw e;
      }
    }
  }
  return { ran: true, state: "error", ...parts, stopped: why };
}

// --- token warnings -------------------------------------------------------------

// The first list the settings map that the adapter's feed carries: personal,
// then each team by id (to-dos, then rocks), then other teams. With none in
// the mirror (a token refused before the first feed read), the first list the
// settings name by sid; the server's scope check refuses one out of scope.
async function firstMappedList(store: AdapterStore, s: NinetySettings): Promise<string | null> {
  const raw = await store.getMeta(FEED_META);
  const lists = raw ? (JSON.parse(raw) as Mirror).lists : {};
  const refs: (ListRef | null)[] = [s.personal.todos];
  for (const id of Object.keys(s.teams).sort()) refs.push(s.teams[id].todos, s.teams[id].rocks);
  refs.push(s.unmapped_teams);
  for (const r of refs) {
    const sid = await resolveRef(store, r);
    if (sid && lists[sid]) return sid;
  }
  const named = refs.find((r): r is string => typeof r === "string");
  return named ? named.toLowerCase() : null;
}

async function resolveRef(store: AdapterStore, r: ListRef | null): Promise<string | null> {
  if (r === null) return null;
  if (typeof r === "string") return r.toLowerCase();
  const raw = await store.getMeta(newListKey(r.new));
  const made = raw ? (JSON.parse(raw) as { sid: string | null; made: boolean }) : null;
  return made?.made && made.sid ? made.sid : null;
}

// The token warning: one owned task, with no link, in the first mapped list.
// Each stage (14, 7 and 3 days before the expiry date, expired, refused) has
// a key; each key warns once, recorded once the server has answered. A new
// stage renames and reopens the task the last one made, so the owner keeps
// one warning; when that task is gone, a new one is made. The sid is stored
// before sending, so a resend is the same mutation, and a warning after a
// removal and a new enable isn't answered from the server's record of the old
// one (the store is wiped with it).
export const TOKEN_WARNING_META = "token_warning";
interface StoredWarning {
  key: string;
  sid: string;
  done: boolean;
  // Rename the task `sid` rather than make it.
  update: boolean;
  title: string;
  note: string;
  // The task was completed because its warning no longer applies.
  resolved?: boolean;
}

async function storedWarning(store: AdapterStore): Promise<StoredWarning | null> {
  const raw = await store.getMeta(TOKEN_WARNING_META);
  if (raw) return JSON.parse(raw) as StoredWarning;
  // Before the stages, each kind kept its own record; the last made task is renamed.
  for (const kind of ["refused", "expiry"]) {
    const old = await store.getMeta(`token_warning:${kind}`);
    const o = old ? (JSON.parse(old) as { key: string; sid: string; done: boolean }) : null;
    if (o?.done) return { key: `legacy:${kind}:${o.key}`, sid: o.sid, done: true, update: false, title: "", note: "" };
  }
  return null;
}

async function warn(d: AdapterDeps, potem: PotemApi, key: string, title: string, note: string): Promise<void> {
  const stored = await storedWarning(d.store);
  if (stored?.key === key && stored.done) return;
  const next: StoredWarning =
    stored?.key === key
      ? stored
      : stored?.done
        ? { key, sid: stored.sid, done: false, update: true, title, note }
        : { key, sid: crypto.randomUUID(), done: false, update: false, title, note };
  await d.store.putMeta(TOKEN_WARNING_META, JSON.stringify(next));
  await sendWarning(d, potem, next);
}

async function sendWarning(d: AdapterDeps, potem: PotemApi, w: StoredWarning): Promise<void> {
  let m: Mutation;
  if (w.update) {
    m = {
      id: `${ADAPTER}-warning-${w.sid}-${sha256Hex(w.key).slice(0, 12)}`,
      at: d.now().toISOString(),
      op: "task.update",
      sid: w.sid,
      fields: { title: w.title, body: w.note, status: "reopen" },
    };
  } else {
    const { settings } = await d.store.getSettings();
    const list = await firstMappedList(d.store, settings);
    if (!list) {
      d.log("token_warning_no_list", { key: w.key });
      return;
    }
    m = {
      id: `${ADAPTER}-warning-${w.sid}`,
      at: d.now().toISOString(),
      op: "task.create",
      sid: w.sid,
      fields: { list_id: list, title: w.title, body: w.note, source_external_id: warningMark(w.sid), link: null },
    };
  }
  const o = outcome((await potem.mutate([m]))[0]);
  if (!o.ok) {
    if (!o.rejected) return; // not tried: again next time
    if (w.update) {
      // The last warning's task is gone (the owner deleted it): make a new one.
      const fresh: StoredWarning = { ...w, sid: crypto.randomUUID(), update: false };
      await d.store.putMeta(TOKEN_WARNING_META, JSON.stringify(fresh));
      await sendWarning(d, potem, fresh);
      return;
    }
    if (errorCode(o.rejected) !== "duplicate_link") d.log("token_warning_refused", { key: w.key, code: errorCode(o.rejected) });
  }
  await d.store.putMeta(TOKEN_WARNING_META, JSON.stringify({ ...w, done: true }));
}

const RENEW = "Create a new Ninety API token, paste it in the Ninety settings with its expiry date, and save.";

// A warning recorded but not yet answered by the server, sent again.
async function retryWarnings(d: AdapterDeps, potem: PotemApi): Promise<void> {
  const stored = await storedWarning(d.store);
  if (stored && !stored.done) await sendWarning(d, potem, stored);
}

// The stage key a warning would have now, or null when none applies: a hold
// first, then how close the expiry date is.
async function currentWarningKey(store: AdapterStore, now: Date): Promise<string | null> {
  const h = await readHold(store);
  const { settings } = await store.getSettings();
  const date = settings.token_expires;
  if (h?.reason === "refused") return `refused:${h.since}`;
  const days = daysLeft(date, now);
  if (date === null || days === null) return null;
  if (days <= 0) return `expired:${date}`;
  const stage = [3, 7, 14].find((n) => days <= n);
  return stage === undefined ? null : `d${stage}:${date}`;
}

// The warning task is completed once nothing calls for it: the token works
// again, or a new token's date is more than 14 days away. A later stage
// renames and reopens it instead (warn). Completing a task the owner deleted
// is refused, and that is the end of it too.
async function resolveWarning(d: AdapterDeps, potem: PotemApi): Promise<void> {
  const w = await storedWarning(d.store);
  if (!w || !w.done || w.resolved || w.key.startsWith("legacy:")) return;
  if ((await currentWarningKey(d.store, d.now())) !== null) return;
  const m: Mutation = {
    id: `${ADAPTER}-warning-${w.sid}-${sha256Hex(w.key).slice(0, 12)}-resolved`,
    at: d.now().toISOString(),
    op: "task.update",
    sid: w.sid,
    fields: { status: "completed" },
  };
  const o = outcome((await potem.mutate([m]))[0]);
  if (!o.ok && !o.rejected) return; // not tried: again next tick
  await d.store.putMeta(TOKEN_WARNING_META, JSON.stringify({ ...w, resolved: true }));
}

// 14, 7 and 3 days before the expiry date, then when it begins.
async function warnExpiry(d: AdapterDeps, potem: PotemApi, now: Date): Promise<void> {
  const { settings } = await d.store.getSettings();
  const date = settings.token_expires;
  const days = daysLeft(date, now);
  if (date === null || days === null) return;
  if (days <= 0) {
    await warn(d, potem, `expired:${date}`, "Ninety sync paused: the token expired", `The Ninety API token expired on ${date}. ${RENEW} Syncing then goes on by itself.`);
    return;
  }
  const stage = [3, 7, 14].find((n) => days <= n);
  if (stage === undefined) return;
  const when = days === 1 ? "tomorrow" : `in ${days} days`;
  await warn(d, potem, `d${stage}:${date}`, `Ninety token expires ${when}`, `The Ninety API token expires on ${date}. ${RENEW}`);
}

async function warnRefused(d: AdapterDeps, potem: PotemApi, since: string): Promise<void> {
  await warn(
    d,
    potem,
    `refused:${since}`,
    "Ninety sync paused: the token was refused",
    "Ninety refused the API token, as it does when a token is revoked. The adapter tries it again every 6 hours, and Test Token tries it now. If it was revoked, paste a new token in the Ninety settings and save.",
  );
}

// --- removal --------------------------------------------------------------------

interface RemovePlan {
  // In each mutation id, so a later removal (after a new enable) isn't
  // answered from the server's record of this one.
  run: string;
  tasks: string[];
  lists: string[];
}

// The owner's request ran past what it may take: the server's relay gives up
// after 10 s, so an answer built after that reaches no one.
class ActionLate extends Error {
  constructor() {
    super("action_late");
    this.name = "ActionLate";
  }
}

// What removal deletes, read now: the tasks the feed shows as the adapter's,
// and the lists it made that the feed still carries. `late` is asked before
// each feed page; a plan that can't finish in time throws ActionLate instead
// of paging on after the owner's request is over.
async function removePlan(store: AdapterStore, potem: PotemApi, late: () => boolean = () => false): Promise<RemovePlan> {
  const tasks = new Set<string>();
  const lists = new Set<string>();
  let cursor: string | null = null;
  for (let resets = 0; ; ) {
    if (late()) throw new ActionLate();
    const page = await potem.changes(cursor);
    if ("reset" in page) {
      if (++resets > 2) throw new PotemError(410, "cursor_reset_loop");
      cursor = null;
      tasks.clear();
      lists.clear();
      continue;
    }
    for (const c of page.changes) {
      const sid = c.id.toLowerCase();
      if (c.kind === "task") {
        if (!c.deleted && c.data.source?.adapter === ADAPTER) tasks.add(sid);
        else tasks.delete(sid);
      } else if (c.kind === "list") {
        if (c.deleted) lists.delete(sid);
        else lists.add(sid);
      }
    }
    cursor = page.cursor;
    if (!page.has_more) break;
  }
  const made = new Set<string>(JSON.parse((await store.getMeta(CREATED_LISTS_META)) || "[]") as string[]);
  const { settings } = await store.getSettings();
  const refs: (ListRef | null)[] = [settings.personal.todos, settings.unmapped_teams, ...Object.values(settings.teams).flatMap((t) => [t.todos, t.rocks])];
  for (const r of refs) if (r !== null && typeof r === "object") {
    const sid = await resolveRef(store, r);
    if (sid) made.add(sid);
  }
  return { run: crypto.randomUUID().slice(0, 8), tasks: [...tasks].sort(), lists: [...made].filter((l) => lists.has(l)).sort() };
}

async function flagAll(store: AdapterStore): Promise<void> {
  for (const s of await store.snapshots()) if (s.state !== "deleted_by_adapter") await store.putSnapshot({ ...s, state: "deleted_by_adapter" });
}

// How far a removal has got, for the settings' status block; null when
// none is under way or its plan isn't read yet.
export async function removalProgress(store: AdapterStore): Promise<{ done: number; total: number } | null> {
  const plan = JSON.parse((await store.getMeta(REMOVE_PLAN_META)) || "null") as RemovePlan | null;
  if (!plan) return null;
  const total = plan.tasks.length + plan.lists.length;
  return { done: Math.min(Number(await store.getMeta(REMOVE_CURSOR_META)) || 0, total), total };
}

// One batch of the removal: "more" while anything is left, "done" once the
// server has been told and the adapter's state is wiped.
export async function removeStep(d: AdapterDeps): Promise<"done" | "more"> {
  const { store } = d;
  if ((await localState(store)) !== "removing") return "done";
  let credential: string | null;
  try {
    credential = await store.getSecret("credential");
  } catch (e) {
    if (!(e instanceof UnreadableSecret)) throw e;
    // Not "never enabled": the tasks it owns are still there. Stop, wipe
    // nothing, and leave it in error for the owner (remove from the server alone).
    await setState(store, "error");
    d.log("remove_stopped", { reason: "secrets_unreadable" });
    return "done";
  }
  if (!credential) {
    // Never enabled: nothing on the server is the adapter's.
    await store.wipe();
    return "done";
  }
  const potem = d.potem(credential);
  try {
    await flagAll(store);
    let plan = JSON.parse((await store.getMeta(REMOVE_PLAN_META)) || "null") as RemovePlan | null;
    if (!plan) {
      // A feed that never ends can't hold the tick: the next tick reads again.
      const stop = Date.now() + PLAN_BUDGET_MS;
      try {
        plan = await removePlan(store, potem, () => Date.now() >= stop);
      } catch (e) {
        if (e instanceof ActionLate) throw new PotemError(503, "plan_timeout");
        throw e;
      }
      await store.putMeta(REMOVE_PLAN_META, JSON.stringify(plan));
      await store.putMeta(REMOVE_CURSOR_META, "0");
    }
    const run = plan.run;
    const items = [...plan.tasks.map((sid) => ({ kind: "task" as const, sid })), ...plan.lists.map((sid) => ({ kind: "list" as const, sid }))];
    const at = Number(await store.getMeta(REMOVE_CURSOR_META)) || 0;
    if (at < items.length) {
      // Tasks and lists never share a batch: a list goes only once its tasks have.
      const batch = items.slice(at, at + REMOVE_BATCH).filter((i) => i.kind === items[at].kind);
      const mutations: Mutation[] = batch.map((i) => ({ id: `${ADAPTER}-remove-${run}-${i.kind}-${i.sid}`, at: d.now().toISOString(), op: `${i.kind}.delete`, sid: i.sid, fields: {} }));
      const results = new Map((await potem.mutate(mutations)).map((r) => [r.id, r]));
      let done = 0;
      for (const m of mutations) {
        const o = outcome(results.get(m.id));
        // Not tried: this one and the rest go again next step.
        if (!o.ok) {
          if (!o.rejected) break;
          // Refused for good (already gone, or a list the server keeps): it stays.
          d.log("remove_refused", { op: m.op, sid: m.sid, code: errorCode(o.rejected) });
        }
        done++;
      }
      if (done === 0) throw new PotemError(503, "remove_not_applied");
      await store.putMeta(REMOVE_CURSOR_META, String(at + done));
      return "more";
    }
    // After the tasks: the server's deleteAdapter drops their ownership rows.
    await potem.reportSelf({ state: "off", synced_fields: [], removed: true });
    await store.wipe();
    d.log("removed", { tasks: plan.tasks.length, lists: plan.lists.length });
    return "done";
  } catch (e) {
    if (!(e instanceof CredentialRevoked)) throw e;
    // The server forgot the adapter already (a server-only remove): its
    // tasks are no longer the adapter's to delete. The owner asked for this
    // removal, so the adapter's own state goes.
    d.log("removed", { credential_revoked: true });
    await forgetReport(store);
    await store.wipe();
    return "done";
  }
}

// --- actions --------------------------------------------------------------------

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// `extra.credential`: enable's new adapter credential, which the relay
// receives from the server (Task 18). `extra.deadline` (epoch ms on the real
// clock) and `extra.signal` say how long the server will still wait for the
// answer: remove, which reads the whole feed, must not start the removal once
// either has passed.
export interface ActionContext {
  credential?: string;
  deadline?: number;
  signal?: AbortSignal;
}

export async function runAction(a: LifecycleAction, body: unknown, d: AdapterDeps, extra: ActionContext = {}): Promise<Answer> {
  const { store } = d;
  const state = await localState(store);
  switch (a) {
    case "enable": {
      // From enabling too: the server answers an enable it didn't keep (cut
      // off, or taken over as stale) with 409 and lets the owner enable
      // again, which reaches an adapter still enabling with a new credential.
      // The new one replaces the stored one, which the server may never have
      // committed.
      if (state !== "off" && state !== "error" && state !== "enabling") return invalidState(state);
      // Without a token the first pass could only fail; after a revoked
      // credential the old token is gone and a new one must be saved first.
      if (!(await secretOrNull(store, "token"))) return { status: 422, body: { error: "token_missing" } };
      // A fresh install gets its install id (ids.ts); one that has synced
      // keeps the ids it has, and a retried enable keeps its own.
      if (!(await store.getMeta(INSTALL_ID_META)) && (await store.snapshots()).length === 0) {
        await store.putMeta(INSTALL_ID_META, [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, "0")).join(""));
      }
      if (extra.credential) await store.putSecret("credential", extra.credential);
      // The server's enable leaves it enabling: the next report must go out.
      await forgetReport(store);
      await setState(store, "enabling");
      return ok({ state: "enabling" });
    }
    case "pause": {
      if (state !== "active" && state !== "error") return invalidState(state);
      await setState(store, "paused");
      await reportQuietly(d, "paused");
      return ok({ state: "paused" });
    }
    case "resume": {
      // The next pass compares Ninety and Potem with the snapshots as usual,
      // so changes made on either side while paused apply by the normal rules.
      if (state !== "paused") return invalidState(state);
      await setState(store, "active");
      await reportQuietly(d, "active");
      return ok({ state: "active" });
    }
    case "test_token": {
      const token = await secretOrNull(store, "token");
      if (!token) return { status: 422, body: { error: "token_missing" } };
      try {
        const teams = await d.ninety(token).teams();
        // Ninety takes it again: a refusal hold ends, and the next due pass syncs.
        if ((await readHold(store))?.reason === "refused") await release(store);
        return ok({ ok: true, teams: teams.length });
      } catch (e) {
        if (!(e instanceof NinetyError)) throw e;
        if (e.code === "unauthorized") {
          if (state === "active") await hold(store, "refused", d.now());
          return { status: 422, body: { error: "token_refused" } };
        }
        return { status: 422, body: { error: `ninety_${e.code}` } };
      }
    }
    case "confirm_deletions": {
      const count = isObject(body) ? body.count : undefined;
      if (typeof count !== "number" || !Number.isInteger(count)) return { status: 422, body: { error: "confirmation_mismatch" } };
      const r = await confirmDeletions(store, count);
      if ("error" in r) {
        const { status, ...rest } = r;
        return { status, body: rest };
      }
      // The held pass runs at the next tick.
      if (state === "error") {
        await setState(store, "active");
        await reportQuietly(d, "active");
      }
      return ok({ state: state === "error" ? "active" : state });
    }
    case "remove":
      return remove(body, d, state, extra);
    default:
      return { status: 422, body: { error: "unknown_action" } };
  }
}

const busy = (): Answer => ({ status: 409, body: { error: "busy", retry: true } });

async function remove(body: unknown, d: AdapterDeps, state: AdapterStateName, ctx: ActionContext): Promise<Answer> {
  const { store } = d;
  if (state === "removing") return ok({ state: "removing" });
  const b = isObject(body) ? body : {};
  // An unreadable credential isn't an absent one: the adapter may well own
  // tasks on the server, so nothing is wiped and nothing is claimed. The owner
  // pastes the token again or removes the adapter from the server alone.
  let credential: string | null;
  try {
    credential = await store.getSecret("credential");
  } catch (e) {
    if (!(e instanceof UnreadableSecret)) throw e;
    return { status: 422, body: { error: "secrets_unreadable" } };
  }
  const late = () => (ctx.deadline !== undefined && Date.now() >= ctx.deadline) || ctx.signal?.aborted === true;
  let plan: RemovePlan | null = null;
  // The server refused the credential: it may have forgotten the adapter
  // (nothing left to delete) or still hold it under a newer credential; the
  // owner is told, since then only the server's own remove clears it there.
  let revoked = false;
  if (credential) {
    // Raced against the deadline: a feed read that hangs must not keep the
    // answer past the server's own.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const over = new Promise<"late">((r) => {
      if (ctx.deadline !== undefined) timer = setTimeout(() => r("late"), Math.max(0, ctx.deadline - Date.now()));
    });
    const planning = removePlan(store, d.potem(credential), late);
    planning.catch(() => undefined);
    try {
      const got = await Promise.race([planning, over]);
      if (got === "late") return busy();
      plan = got;
    } catch (e) {
      if (e instanceof ActionLate) return busy();
      if (e instanceof CredentialRevoked) revoked = true;
      else if (!(e instanceof PotemError)) throw e;
      // Can't answer: nothing to count now.
    } finally {
      clearTimeout(timer);
    }
  }
  const preview = { tasks: plan?.tasks.length ?? 0, lists: plan?.lists.length ?? 0 };
  const flag = revoked ? { credential_revoked: true } : {};
  if (!Object.hasOwn(b, "confirm")) return late() ? busy() : ok({ preview, ...flag });
  if (b.confirm !== (d.name ?? DEFAULT_NAME)) return { status: 422, body: { error: "confirmation_mismatch", preview, ...flag } };
  // The server has given up (or the budget is spent): a removal begun now
  // would run on a consent whose answer never arrived, and the owner would
  // see a failure for something that is happening.
  if (late()) return busy();
  await setState(store, "removing");
  await flagAll(store);
  // Without a plan (the server didn't answer), removeStep reads one.
  await store.putMeta(REMOVE_PLAN_META, plan ? JSON.stringify(plan) : "");
  await store.putMeta(REMOVE_CURSOR_META, "0");
  await reportQuietly(d, "removing");
  d.log("remove_started", preview);
  return ok({ state: "removing", preview, ...flag });
}
