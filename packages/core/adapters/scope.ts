// What an adapter may change through POST /sync/mutations. The owner's
// mutations pass through applyBatch unchecked; an adapter's each go through
// checkAdapterMutation first (sync/mutations.ts CallerRules), inside the
// batch's write lease. An adapter writes only into the lists the owner put in
// its scope and only to tasks it owns; everything else is adapter_scope.
// Every refusal is the same `adapter_scope`, decided before the batch resolves
// any sid, so the answers never tell an adapter whether something outside its
// scope exists.
import { log } from "../log";
import type { IndexBackend } from "../ports";
import { normalizeSid, type CallerRules, type MutationIn } from "../sync/mutations";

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
  // Whether a list or task sid has ever been issued (live or deleted).
  known: (kind: "list" | "task", sid: string) => Promise<boolean>;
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
  "link.update": "link",
  "link.delete": "link",
};

// `attempt.retry`: an earlier attempt of this same mutation (same adapter, op
// and sid) may have made what it names, so a sid that now exists can be its own.
export async function checkAdapterMutation(
  m: MutationIn,
  ctx: AdapterMutationContext,
  attempt: { retry: boolean } = { retry: false },
): Promise<null | { error: "adapter_scope" }> {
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
      return allowedIf(attempt.retry || !(await ctx.known("task", m.sid)) || (await owns(m.sid)));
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
    case "step.create":
    case "link.create":
      return allowedIf(await owns(f.task_id));
  }
  const item = ITEM_OPS[m.op];
  if (item) return allowedIf(await owns(await ctx.taskOf(item, m.sid)));
  // Every list op but list.create (list.delete of a list the adapter made
  // arrives with task_source, plan Task 6), and every list group, My Day,
  // settings, theme image and attachment op.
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
    // task_source arrives in plan Task 6, which replaces these two stubs; until
    // then no task is an adapter's, so every op on an existing task is refused.
    ownerOf: async () => null,
    taskOf: async () => null,
    listOf: async (taskSid) => {
      const list = (await index.syncTask(taskSid))?.data.list_id;
      return list ? normalizeSid(list) : null;
    },
    known: async (kind, sid) => {
      const r = await index.resolveSids([{ kind, sid }]);
      return Boolean(r[`${kind}:${sid}`]?.graph_id);
    },
  };
  return {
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
