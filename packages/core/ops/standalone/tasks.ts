// Standalone forms of ops/tasks.ts: the same names and signatures, writing the index
// alone. Every task, Graph-keyed or made here, is addressed by its row key; a
// move only changes the row's list, so nothing is copied and the id stays.
import { log } from "../../log";
import { loadLinkRules } from "../../config/loader";
import { runLinkRules } from "../../config/link-rules-engine";
import type { SubstrateTask } from "../../graph/substrate-client";
import type { TodoTask } from "../../graph/types";
import type { TaskFields } from "../../index/standalone-writes";
import { rowToTask, type TaskRow } from "../../index/sql";
import type { OpsContext } from "../context";
import { computeOrder, orderValues, type ReorderPosition } from "../position";
import { err, ok, type ToolResult } from "../result";
import { linkRuleGuard, type CreateTaskInput, type LinkRulesOutcome, type MoveTaskOutcome, type UpdateTaskInput } from "../tasks";
import { applyStandalone, mintSid, rowToSubstrateTask } from "./common";
import { normalizeOrder } from "../../util/order-format";

const DATE_FIELDS = new Set(["due", "start", "reminder", "completed_date"]);
const DATE_HINT =
  "Use ISO 8601: a date (2026-10-20), a local date/time (2026-10-20T09:00), or one with an offset (2026-10-20T09:00:00-04:00).";

// applyStandalone's refusal of a field, as the Graph form reports it.
function invalidField(field: string, input: Record<string, unknown>) {
  return DATE_FIELDS.has(field) ? err("invalid_date", { field, value: input[field], hint: DATE_HINT }) : err("invalid_field", { field });
}

// The task in `list_id`, or null: the Graph forms address a task through its
// list, and a task in another list is not found there.
async function taskIn(ctx: OpsContext, list_id: string, task_id: string): Promise<TaskRow | null> {
  const row = await ctx.index.getTaskRow(task_id);
  return row && row.list_id === list_id ? row : null;
}

// The link rules for a task's title and body, before the write: To Do allows
// one link per task, so the first match becomes the rule link (written in the
// same transaction as the task) unless the task already has one.
async function ruleLink(
  ctx: OpsContext,
  task: { title: string; body: string | null },
  hasLink: boolean,
  // An adapter owns the task: rules never touch it.
  owned = false,
): Promise<{ rule_link?: { sid: string; url: string; title: string }; outcome: LinkRulesOutcome }> {
  try {
    const config = await loadLinkRules(ctx.env);
    if (owned || config.rules.filter((r) => r.enabled).length === 0) return { outcome: { created: [], skipped: [], failed: [] } };
    const reserved: LinkRulesOutcome["skipped"] = [];
    const matches = runLinkRules(config, { title: task.title, body: { content: task.body } }, linkRuleGuard(ctx.env, reserved));
    const skip = (m: (typeof matches)[number]) => ({ match: m, reason: "todo_one_linked_resource_per_task" });
    if (matches.length === 0) return { outcome: { created: [], skipped: reserved, failed: [] } };
    if (hasLink) return { outcome: { created: [], skipped: matches.map(skip), failed: [] } };
    const [first, ...rest] = matches;
    return {
      rule_link: { sid: mintSid(), url: first.url, title: first.displayName },
      outcome: { created: [first], skipped: rest.map(skip), failed: [] },
    };
  } catch (e) {
    log.warn("link_rules_failed", { error: String(e) });
    return { outcome: { created: [], skipped: [], failed: [], error: e instanceof Error ? e.message : String(e) } };
  }
}

async function storedTask(ctx: OpsContext, task_id: string): Promise<TodoTask> {
  const row = await ctx.index.getTaskRow(task_id);
  if (!row) throw new Error(`standalone task ${task_id} missing after its write`);
  return rowToTask(row);
}

export function createTask(
  ctx: OpsContext,
  input: CreateTaskInput,
): Promise<ToolResult<{ list_id: string; task: TodoTask; link_rules: LinkRulesOutcome }>> {
  const { list_id, sid, source, ...fields } = input;
  return ctx.writes.run(async () => {
    // An adapter's create carries its own marked link, and its task_source row
    // goes in with the task; link rules never touch an adapter's task.
    const rules = source
      ? { outcome: { created: [], skipped: [], failed: [] } as LinkRulesOutcome }
      : await ruleLink(ctx, { title: input.title, body: input.body ?? null }, false);
    const link = source?.link
      ? { sid: mintSid(), url: source.link.url, title: source.link.title ?? "", application_name: source.link.application_name, external_id: source.link.external_id }
      : rules.rule_link;
    const nowMs = Date.now();
    const r = await applyStandalone(ctx, {
      op: "task.create",
      sid: sid ?? mintSid(),
      list: list_id,
      fields: fields as TaskFields,
      // The top of the list, as To Do puts a new task.
      order: new Date(nowMs).toISOString(),
      now_ms: nowMs,
      ...(link ? { rule_link: link } : {}),
      ...(source ? { source: { adapter_id: source.adapter_id, external_id: source.external_id } } : {}),
    });
    if (!r.ok) {
      if (r.reason === "not_found") return err("list_not_found", { list_id });
      if (r.reason === "sid_in_use") return err("sid_in_use", { list_id });
      if (r.reason === "duplicate_source") return err("duplicate_link", { list_id });
      return invalidField(r.field ?? "", input);
    }
    return ok({ list_id, task: await storedTask(ctx, r.key), link_rules: rules.outcome });
  });
}

// if_match has nothing to match locally (the index keeps no ETag) and is
// ignored. link_rules is present only when title or body changed.
export function updateTask(
  ctx: OpsContext,
  input: UpdateTaskInput,
): Promise<ToolResult<{ list_id: string; task: TodoTask; link_rules?: LinkRulesOutcome }>> {
  const { list_id, task_id, if_match: _ifMatch, ...fields } = input;
  return ctx.writes.run(async () => {
    const row = await taskIn(ctx, list_id, task_id);
    if (!row) return err("task_not_found", { list_id, task_id });
    const textChanged = input.title !== undefined || input.body !== undefined;
    const rules = textChanged
      ? await ruleLink(
          ctx,
          { title: input.title ?? row.title, body: input.body ?? row.body_content },
          (await ctx.index.getLinkedResources(task_id)).length > 0,
          (await ctx.index.taskOwner(task_id)) !== null,
        )
      : undefined;
    const r = await applyStandalone(ctx, {
      op: "task.update",
      task: task_id,
      fields,
      now_ms: Date.now(),
      ...(rules?.rule_link ? { rule_link: rules.rule_link } : {}),
    });
    if (!r.ok) {
      if (r.reason === "not_found") return err("task_not_found", { list_id, task_id });
      if (r.reason === "sid_in_use") return err("sid_in_use", { list_id, task_id });
      return invalidField(r.field ?? "", input);
    }
    const task = await storedTask(ctx, task_id);
    return ok(rules ? { list_id, task, link_rules: rules.outcome } : { list_id, task });
  });
}

// Attachment bytes behind the deleted rows are left to the blob sweep.
export function deleteTask(
  ctx: OpsContext,
  input: { list_id: string; task_id: string },
): Promise<ToolResult<{ list_id: string; task_id: string }>> {
  const { list_id, task_id } = input;
  return ctx.writes.run(async () => {
    if (!(await taskIn(ctx, list_id, task_id))) return err("task_not_found", { list_id, task_id });
    const r = await applyStandalone(ctx, { op: "task.delete", task: task_id });
    return r.ok ? ok({ list_id, task_id }) : err("task_not_found", { list_id, task_id });
  });
}

export function moveTask(
  ctx: OpsContext,
  input: { task_id: string; from_list_id: string; to_list_id: string },
): Promise<ToolResult<MoveTaskOutcome>> {
  const { task_id, from_list_id, to_list_id } = input;
  return ctx.writes.run(async () => {
    if (!(await taskIn(ctx, from_list_id, task_id))) return err("task_not_found", { list_id: from_list_id, task_id });
    const r = await applyStandalone(ctx, { op: "task.move", task: task_id, list: to_list_id });
    if (!r.ok) return r.field === "list" ? err("list_not_found", { list_id: to_list_id }) : err("task_not_found", { list_id: from_list_id, task_id });
    return ok({ status: "moved", method: "standalone", task_id, previous_task_id: task_id, from_list_id, to_list_id });
  });
}

// The task's manual position among its list's tasks (order_datetime, a later
// value nearer the top).
export function reorderTask(
  ctx: OpsContext,
  input: { list_id: string; task_id: string; position: ReorderPosition },
): Promise<ToolResult<{ list_id: string; task_id: string; task: SubstrateTask; order_datetime: string }>> {
  const { list_id, task_id, position } = input;
  return ctx.writes.run(async () => {
    if (!(await taskIn(ctx, list_id, task_id))) return err("task_not_found", { list_id, task_id });
    const others = (await ctx.index.listTaskOrders(list_id)).filter((t) => t.task_id !== task_id);
    const computed = await computeOrder(position, {
      neighbors: () => orderValues(others.map((t) => t.order_datetime)),
      reference: async (id) => {
        const ref = others.find((t) => t.task_id === id);
        return ref ? ok(ref.order_datetime) : err("reference_not_in_list", { list_id, reference_task_id: id });
      },
      noOrder: (id) =>
        err("reference_has_no_order", {
          reference_task_id: id,
          hint: "The reference task has no manual-order value; move it first (e.g. position 'top').",
        }),
    });
    if (!computed.ok) return computed;
    const r = await applyStandalone(ctx, { op: "task.order", task: task_id, order: computed.value });
    if (!r.ok) return err("task_not_found", { list_id, task_id });
    const row = await ctx.index.getTaskRow(task_id);
    return ok({ list_id, task_id, task: rowToSubstrateTask(row!), order_datetime: normalizeOrder(computed.value) });
  });
}
