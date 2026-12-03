// What an adapter may change through POST /sync/mutations. The owner's
// mutations pass through applyBatch unchecked; an adapter's each go through
// checkAdapterMutation first (sync/mutations.ts CallerRules), inside the
// batch's write lease. An adapter creates, moves and adopts tasks only within
// the lists the owner put in its scope, and edits or deletes only tasks it
// owns, wherever they are; everything else is adapter_scope.
// Every refusal is the same `adapter_scope` (but for a create of a sid the
// adapter itself owns), decided before the batch resolves any sid, so the
// answers never tell an adapter whether something outside its scope exists.
import { log } from "../log";
import type { IndexBackend } from "../ports";
import { ADAPTER_FIELDS, normalizeSid, type CallerRules, type MutationIn } from "../sync/mutations";

export interface AdapterMutationContext {
  adapterId: string;
  // List sids in the adapter's scope, lowercase.
  scope: Set<string>;
  // The scope lists the adapter's own list.create made, lowercase.
  ownLists: Set<string>;
  // The adapter that owns a task (task_source.adapter_id), or null.
  ownerOf: (taskSid: string) => Promise<string | null>;
  // The list sid a task is in now, or null when unknown.
  listOf: (taskSid: string) => Promise<string | null>;
  // The task sid a step or link belongs to, or null when unknown.
  taskOf: (kind: "step" | "link", sid: string) => Promise<string | null>;
  // Whether a sid has ever been issued (live or deleted).
  known: (kind: "list" | "task" | "step" | "link", sid: string) => Promise<boolean>;
  // Whether a task sid names a live task.
  live: (taskSid: string) => Promise<boolean>;
}

const SCOPE_ERROR = { error: "adapter_scope" } as const;

// The ops an adapter may send with a position, by the neighbour's kind: a task
// next to a task in a scope list or one it owns, a step next to a step of a
// task it owns.
const POSITIONED: Record<string, "task" | "step"> = {
  "task.create": "task",
  "task.move": "task",
  "task.reorder": "task",
  "step.create": "step",
  "step.reorder": "step",
};

// Ops on a task's steps and links, named by the step's or link's own sid.
const ITEM_OPS: Record<string, "step" | "link"> = {
  "step.update": "step",
  "step.delete": "step",
  "step.reorder": "step",
  "link.delete": "link",
};

// `attempt.retry`: an earlier attempt of this same mutation (same adapter, op
// and sid) may have made what it names, so a sid that now exists can be its own.
// Every refusal is adapter_scope, except that a task.create with the sid of a
// task the adapter already owns answers sid_in_use (live) or deleted: that
// task is the adapter's own, so the answer tells it nothing new.
export async function checkAdapterMutation(
  m: MutationIn,
  ctx: AdapterMutationContext,
  attempt: { retry: boolean } = { retry: false },
): Promise<null | { error: "adapter_scope" | "sid_in_use" | "deleted" }> {
  const f = m.fields ?? {};
  const inScope = (list: unknown) => typeof list === "string" && ctx.scope.has(normalizeSid(list));
  const owns = async (task: unknown) => typeof task === "string" && (await ctx.ownerOf(normalizeSid(task))) === ctx.adapterId;
  // A task the adapter may see: one in a scope list, or one it owns.
  const visible = async (task: string) => inScope(await ctx.listOf(task)) || (await owns(task));
  const allowedIf = (ok: boolean) => (ok ? null : SCOPE_ERROR);

  // A position names a neighbour, and the answer could tell whether it exists,
  // so an adapter may send one only on these ops, and only next to something
  // it may see. Any other op with a position (lists, groups, My Day, an op
  // added later) is refused: deny unless listed.
  if (m.position !== undefined) {
    const kind = POSITIONED[m.op];
    if (!kind) return SCOPE_ERROR;
    const p = m.position as { before?: unknown; after?: unknown };
    const neighbour = typeof p.before === "string" ? p.before : typeof p.after === "string" ? p.after : null;
    if (neighbour !== null) {
      const n = normalizeSid(neighbour);
      const seen = kind === "task" ? await visible(n) : await owns(await ctx.taskOf("step", n));
      if (!seen) return SCOPE_ERROR;
    }
  }

  switch (m.op) {
    // A sid already issued is someone else's unless this is a retry of the
    // adapter's own attempt, or a task it owns.
    case "task.create":
      if (!inScope(f.list_id)) return SCOPE_ERROR;
      if (attempt.retry || !(await ctx.known("task", m.sid))) return null;
      if (!(await owns(m.sid))) return SCOPE_ERROR;
      return { error: (await ctx.live(m.sid)) ? "sid_in_use" : "deleted" };
    // From one scope list to another, and only a task the adapter owns.
    case "task.move":
      return allowedIf(inScope(f.list_id) && (await owns(m.sid)) && inScope(await ctx.listOf(m.sid)));
    // The server adds the new list to the adapter's scope once it is made. A
    // sid already issued is allowed only as the adapter's own list.
    case "list.create":
      return allowedIf(attempt.retry || ctx.ownLists.has(m.sid) || !(await ctx.known("list", m.sid)));
    case "task.update":
    case "task.delete":
    case "task.reorder":
      return allowedIf(await owns(m.sid));
    // The same existence rule as task.create: a step or link sid already
    // issued is answered only for a retry or a step or link of the adapter's
    // own task, so the answer never says that one exists elsewhere.
    case "step.create":
    case "link.create": {
      if (!(await owns(f.task_id))) return SCOPE_ERROR;
      const kind = m.op === "step.create" ? "step" : "link";
      return allowedIf(attempt.retry || !(await ctx.known(kind, m.sid)) || (await owns(await ctx.taskOf(kind, m.sid))));
    }
    // With external_id this is an adoption (sync/executor.ts) of a task no
    // adapter owns, which must be in a scope list, or the adapter marking a
    // link of its own task again, wherever the task is: the executor
    // (adoptLink) then requires the mark to be the task's own. Without, an
    // edit of its own task's link.
    case "link.update": {
      const task = await ctx.taskOf("link", m.sid);
      if (f.external_id === undefined) return allowedIf(await owns(task));
      if (task === null) return SCOPE_ERROR;
      const owner = await ctx.ownerOf(task);
      if (owner === ctx.adapterId) return null;
      return allowedIf(owner === null && inScope(await ctx.listOf(task)));
    }
    // Only a list the adapter made; the executor checks, under the lease,
    // that it isn't excluded and holds no task.
    case "list.delete":
      return allowedIf(ctx.ownLists.has(m.sid));
  }
  const item = ITEM_OPS[m.op];
  if (item) return allowedIf(await owns(await ctx.taskOf(item, m.sid)));
  // Every other list op, and every list group, My Day, settings, theme image
  // and attachment op.
  return SCOPE_ERROR;
}

// The rules applyBatch runs for one adapter's batch.
export async function adapterMutationRules(index: IndexBackend, adapterId: string): Promise<CallerRules> {
  const rows = await index.adapterScope(adapterId);
  const scope = new Set(rows.map((s) => normalizeSid(s.list_sid)));
  const ownLists = new Set(rows.filter((s) => s.created_by_adapter).map((s) => normalizeSid(s.list_sid)));
  const ctx: AdapterMutationContext = {
    adapterId,
    scope,
    ownLists,
    ownerOf: async (taskSid) => (await index.taskSource(taskSid))?.adapter_id ?? null,
    taskOf: (kind, sid) => index.parentTaskSid(kind, sid),
    listOf: async (taskSid) => {
      const list = (await index.syncTask(taskSid))?.data.list_id;
      return list ? normalizeSid(list) : null;
    },
    known: async (kind, sid) => {
      const r = await index.resolveSids([{ kind, sid }]);
      return Boolean(r[`${kind}:${sid}`]?.graph_id);
    },
    live: async (taskSid) => {
      const r = await index.resolveSids([{ kind: "task", sid: taskSid }]);
      return r[`task:${taskSid}`]?.live === true;
    },
  };
  return {
    fields: ADAPTER_FIELDS,
    async refuse(m, attempt) {
      return (await checkAdapterMutation(m, ctx, attempt))?.error ?? null;
    },
    async created(m) {
      if (m.op !== "list.create") return;
      // The list exists; a failure here must not fail the mutation. The
      // result isn't stored yet, so the adapter's retry runs this again.
      try {
        await index.markListCreatedByAdapter(adapterId, m.sid);
      } catch (e) {
        log.error("adapter_scope_mark_failed", { adapter: adapterId, error: e instanceof Error ? e.message : String(e) });
        return;
      }
      // A later mutation in this batch may name the new list.
      scope.add(m.sid);
      ownLists.add(m.sid);
    },
  };
}
