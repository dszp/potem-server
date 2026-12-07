// What the Ninety adapter needs from the world around it. Each host (the
// adapter Worker, the Node process) implements these; the adapter's own code
// reaches Potem and its storage only through them.

import type { BudgetLimits } from "./budget";
import type { NinetyClient } from "@potem/ninety/client";
import type { AdapterStateName } from "@potem/core/adapters/registry";
import type { FeedComment, FeedList, FeedPage, FeedStep, FeedTask } from "@potem/core/index/feed-types";
import type { MutationIn, MutationResult } from "@potem/core/sync/mutations";

export type { AdapterStateName, FeedComment, FeedList, FeedPage, FeedStep, FeedTask, MutationResult };
export type Mutation = MutationIn;

// The server's /api/v1, called with the adapter's credential.
export interface PotemApi {
  // A 410 (the scope changed, or the cursor expired) surfaces as { reset: true }:
  // pull again from a null cursor.
  changes(cursor: string | null): Promise<FeedPage | { reset: true }>;
  mutate(batch: Mutation[]): Promise<MutationResult[]>;
  task(sid: string): Promise<FeedTask | null>;
  // From GET /adapter/self.
  info(): Promise<{ sub_resources: boolean; backfill_remaining: number; backfill_failing?: number }>;
  reportSelf(s: { state: AdapterStateName; synced_fields: string[]; problem?: string | null; removed?: boolean }): Promise<void>;
}

// The Ninety token, the adapter's Potem credential, and the private half of
// the key the apps seal secrets to (a JWK).
export type SecretName = "token" | "credential" | "private_key";

// The fields the adapter compares between Ninety and Potem.
export type SyncedField = "title" | "body" | "due" | "completed" | "comments";

// What the adapter remembers about one synced record.
export interface Snapshot {
  id: string; // "todo-<id>" | "rock-<id>" | "milestone-<id>"
  kind: "todo" | "rock" | "milestone";
  task_sid: string;
  list_sid: string;
  ninety: Record<SyncedField, string>; // hashes of what Ninety had at the last sync
  potem: Record<SyncedField, string>; // hashes of what the feed showed after our write applied
  baseline_ms: Partial<Record<SyncedField, number>>; // when the field was last enabled in writes
  counter: number; // mutation-id counter, stored before sending
  state: "live" | "owner_deleted" | "deleted_by_adapter" | "released";
  // The task isn't in the adapter's feed (its list excluded, a full pull
  // without it, ownership lost), but nothing shows the owner deleted it:
  // nothing is planned for it until it is back.
  missing?: boolean;
  // Runs in a row that ended with it missing (inbound.ts MISSING_RELEASE_PASSES).
  missing_passes?: number;
  // A milestone: its rock's id.
  parent?: string;
  // A milestone kept as a step of its rock's task (milestones: "steps"): the
  // step's sid. task_sid is then the rock's task.
  step?: string;
  // A milestone task whose plain rock link was added (or found): it is never
  // added again, so an owner who removes it keeps it removed.
  linked?: boolean;
  // A milestone whose rock read archived when it left the listing (gone.ts):
  // not judged again until it is listed again.
  parent_archived?: boolean;
  // An owner_deleted to-do whose archive outbound has planned (or found
  // nothing to do for): never planned again (outbound.ts).
  archived_planned?: boolean;
}

// A Ninety client for a token. Only outbound.ts asks for one that can write
// (allowWrites set); the hosts pass the option through and never set it.
// timeoutMs is each request's deadline (the client's default when absent);
// signal cancels every request, in flight or later.
// beforeRequest runs before each request the client makes (the host passes it
// to createNinetyClient): the tick's call budget (budget.ts).
export type NinetyFactory = (token: string, o?: { allowWrites?: boolean; timeoutMs?: number; signal?: AbortSignal; beforeRequest?: () => void }) => NinetyClient;

// Structured log lines: ids, counts and codes, never titles or text.
export type Logger = (event: string, fields: Record<string, unknown>) => void;

// What the lifecycle (lifecycle.ts) and the relay and tick (handler.ts) run on.
export interface AdapterDeps {
  store: AdapterStore;
  // The server's /api/v1 with the adapter's credential.
  potem: (credential: string) => PotemApi;
  ninety: NinetyFactory;
  now: () => Date;
  log: Logger;
  // What one tick may spend (budget.ts); DEFAULT_BUDGET when the host passes none.
  budget?: BudgetLimits;
  // The adapter's name as ADAPTERS gives it, which remove's confirm must
  // equal; "Ninety.io" when the host doesn't pass one.
  name?: string;
}

// putSettings was given a rev other than the stored one: another device saved first.
export class StaleSettings extends Error {
  constructor(readonly expected: number, readonly given: number) {
    super("stale_settings");
    this.name = "StaleSettings";
  }
}

// A stored secret that can't be opened: sealed under another ADAPTER_SEAL_KEY,
// or damaged. Named so callers can tell it from a missing secret and from a
// store failure; the value is never in the message.
export class UnreadableSecret extends Error {
  constructor(readonly secret: SecretName) {
    super("secret_unreadable");
    this.name = "UnreadableSecret";
  }
}

// The adapter's own state, one per host (SQLite in a Durable Object on
// Cloudflare, node:sqlite on Node). Secrets are sealed at rest with the host's
// ADAPTER_SEAL_KEY (../at-rest.ts); the backing tables never hold them in
// clear. Every read returns a copy.
export interface AdapterStore {
  getSettings(): Promise<{ settings: NinetySettings; rev: number }>;
  // Saves at `rev` (the rev the caller read) and returns the new rev; throws
  // StaleSettings when `rev` isn't the stored one.
  putSettings(s: NinetySettings, rev: number): Promise<number>;
  // Throws UnreadableSecret when the stored value can't be opened.
  getSecret(n: SecretName): Promise<string | null>;
  putSecret(n: SecretName, v: string): Promise<void>;
  deleteSecret(n: SecretName): Promise<void>;
  snapshot(id: string): Promise<Snapshot | null>;
  putSnapshot(s: Snapshot): Promise<void>;
  deleteSnapshot(id: string): Promise<void>;
  snapshots(): Promise<Snapshot[]>;
  getMeta(k: string): Promise<string | null>;
  putMeta(k: string, v: string): Promise<void>;
  // Removes everything: settings go back to the defaults at rev 0.
  wipe(): Promise<void>;
}

// A list the owner picked: its sid, or a list the adapter will create by name.
// null in a mapping means "off".
export type ListRef = string | { new: string };

export const WRITE_FIELDS = ["title", "body", "due", "completed", "archived"] as const;
export type WriteField = (typeof WRITE_FIELDS)[number];
export type Writes = "off" | "dry_run" | WriteField[];

export type MilestoneMode = "tasks" | "steps" | "off";

export interface TeamMapping {
  todos: ListRef | null;
  rocks: ListRef | null;
  milestones: MilestoneMode;
}

export interface NinetySettings {
  poll_minutes: number;
  writes: Writes;
  ninety_email: string; // the owner's Ninety login, to learn their user id
  personal: { todos: ListRef | null };
  teams: Record<string, TeamMapping>; // keyed by Ninety team id
  unmapped_teams: ListRef | null;
  import_completed_days: number;
  token_expires: string | null; // YYYY-MM-DD
}

// The settings form, as GET /settings serves it. The server reads `id`,
// `type`, `fields` and `repeat` (packages/core/adapters/list-refs.ts); the
// apps render the rest.
export type SchemaFieldType = "secret" | "boolean" | "number" | "date" | "text" | "list_ref" | "choice" | "multi_choice" | "group";

export interface SchemaOption {
  value: string;
  label: string;
}

// A fixed row of a repeat group: its key and the name the apps show for it.
export interface SchemaRow {
  key: string;
  label: string;
}

export interface SchemaField {
  id: string;
  type: SchemaFieldType;
  label: string;
  help?: string;
  default?: unknown;
  min?: number;
  max?: number;
  // choice and multi_choice: the values to pick from.
  options?: SchemaOption[];
  // multi_choice: values that stand alone instead of a list (writes' "off" and "dry_run").
  exclusive?: SchemaOption[];
  // group: its fields; with repeat, one row of them per key.
  fields?: SchemaField[];
  repeat?: true;
  // repeat: when present, the only rows there are; the apps show one per entry,
  // titled by label, and add or remove none. Absent: rows are keyed by what
  // the owner types.
  rows?: SchemaRow[];
}

export interface AdapterSchema {
  fields: SchemaField[];
}
