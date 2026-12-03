// What an adapter may change through POST /sync/mutations. The owner's
// mutations pass through applyBatch unchecked; an adapter's each go through
// checkAdapterMutation first (sync/mutations.ts CallerRules), inside the
// batch's write lease. An adapter writes only into the lists the owner put in
// its scope and only to tasks it owns; everything else is adapter_scope.
import { log } from "../log";
import type { IndexBackend } from "../ports";
import { normalizeSid, type CallerRules, type MutationIn } from "../sync/mutations";

export interface AdapterMutationContext {
  adapterId: string;
  // List sids in the adapter's scope, lowercase.
  scope: Set<string>;
  // The adapter that owns a task (task_source.adapter_id), or null.
  ownerOf: (taskSid: string) => Promise<string | null>;
  // The list sid a task is in now, or null when unknown.
  listOf: (taskSid: string) => Promise<string | null>;
  // The task sid a step or link belongs to, or null when unknown.
  taskOf: (kind: "step" | "link", sid: string) => Promise<string | null>;
}

const SCOPE_ERROR = { error: "adapter_scope" } as const;

// Ops on a task's steps and links, named by the step's or link's own sid.
const ITEM_OPS: Record<string, "step" | "link"> = {
  "step.update": "step",
  "step.delete": "step",
  "step.reorder": "step",
  "link.update": "link",
  "link.delete": "link",
};

export async function checkAdapterMutation(
  m: MutationIn,
  ctx: AdapterMutationContext,
): Promise<null | { error: "adapter_scope" }> {
  const f = m.fields ?? {};
  const inScope = (list: unknown) => typeof list === "string" && ctx.scope.has(normalizeSid(list));
  const owns = async (task: unknown) => typeof task === "string" && (await ctx.ownerOf(normalizeSid(task))) === ctx.adapterId;
  const allowedIf = (ok: boolean) => (ok ? null : SCOPE_ERROR);

  switch (m.op) {
    case "task.create":
      return allowedIf(inScope(f.list_id));
    // From one scope list to another, and only a task the adapter owns.
    case "task.move":
      return allowedIf(inScope(f.list_id) && (await owns(m.sid)) && inScope(await ctx.listOf(m.sid)));
    // The server adds the new list to the adapter's scope once it is applied.
    case "list.create":
      return null;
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
  const scope = new Set((await index.adapterScope(adapterId)).map((s) => normalizeSid(s.list_sid)));
  const ctx: AdapterMutationContext = {
    adapterId,
    scope,
    // task_source arrives in plan Task 6, which replaces these two stubs; until
    // then no task is an adapter's, so every op on an existing task is refused.
    ownerOf: async () => null,
    taskOf: async () => null,
    listOf: async (taskSid) => (await index.syncTask(taskSid))?.data.list_id ?? null,
  };
  return {
    async refuse(m) {
      return (await checkAdapterMutation(m, ctx))?.error ?? null;
    },
    async applied(m) {
      if (m.op !== "list.create") return;
      // The list exists; a failure here must not fail the batch. The
      // adapter's retry of this mutation is a duplicate, which runs this again.
      try {
        await index.markListCreatedByAdapter(adapterId, m.sid);
      } catch (e) {
        log.error("adapter_scope_mark_failed", { adapter: adapterId, error: e instanceof Error ? e.message : String(e) });
        return;
      }
      // A later task.create in this batch may name the new list.
      scope.add(m.sid);
    },
  };
}
