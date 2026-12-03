// Standalone forms of ops/lists.ts: the same names and signatures, writing the index
// alone. Positions are computed by the Graph forms' own helpers over the
// index's sidebar, and the default list keeps the refusals To Do gives it.
import { rowToList } from "../../index/sql";
import type { TodoTaskList } from "../../graph/types";
import type { OpsContext } from "../context";
import { listOrder, pinTodo, topLevelOrder, type SidebarPosition } from "../lists";
import { err, ok, type ToolResult } from "../result";
import { applyStandalone, mintSid } from "./common";

async function storedList(ctx: OpsContext, list_id: string): Promise<ToolResult<{ list: TodoTaskList }>> {
  const row = await ctx.index.getList(list_id);
  return row ? ok({ list: rowToList(row) }) : err("list_not_found", { list_id });
}

const isDefault = async (ctx: OpsContext, list_id: string) => (await ctx.index.getList(list_id))?.wellknown === "defaultList";

export function createList(ctx: OpsContext, input: { display_name: string; sid?: string }): Promise<ToolResult<{ list: TodoTaskList }>> {
  return ctx.writes.run(async () => {
    // The top of the sidebar, as To Do puts a new list. Every standalone list but
    // the default one has an order, so any of them can be a reorder's reference.
    const order = await topLevelOrder(ctx, null, { kind: "top" }, true);
    if (!order.ok) return order;
    const r = await applyStandalone(ctx, { op: "list.create", sid: input.sid ?? mintSid(), name: input.display_name, order: order.value });
    if (!r.ok) return err(r.reason === "sid_in_use" ? "sid_in_use" : "invalid_field", { field: r.field ?? "sid" });
    const made = await storedList(ctx, r.key);
    // Pinned todo, as the Graph form does: a name matching an excluded
    // pattern must not hide the list just made.
    if (made.ok) await pinTodo(ctx, made.value.list);
    return made;
  });
}

export function updateList(ctx: OpsContext, input: { list_id: string; display_name: string }): Promise<ToolResult<{ list: TodoTaskList }>> {
  const { list_id } = input;
  return ctx.writes.run(async () => {
    const r = await applyStandalone(ctx, { op: "list.rename", list: list_id, name: input.display_name });
    return r.ok ? storedList(ctx, list_id) : err("list_not_found", { list_id });
  });
}

// Only the theme color is kept; the background has no column yet (the Graph
// form's callers send only the color).
export function setListAppearance(
  ctx: OpsContext,
  input: { list_id: string; theme?: { color?: string; background?: string }; group_id?: string | null },
): Promise<ToolResult<{ list_id: string }>> {
  const { list_id } = input;
  return ctx.writes.run(async () => {
    if (input.group_id !== undefined && (await isDefault(ctx, list_id))) return err("default_list", { list_id });
    const r = await applyStandalone(ctx, {
      op: "list.appearance",
      list: list_id,
      ...(input.theme?.color !== undefined ? { theme_color: input.theme.color } : {}),
      ...(input.group_id !== undefined ? { group_id: input.group_id } : {}),
    });
    if (r.ok) return ok({ list_id });
    return r.field === "group_id" ? err("list_group_not_found", { group_id: input.group_id }) : err("list_not_found", { list_id });
  });
}

export function reorderList(
  ctx: OpsContext,
  input: { list_id: string; position: SidebarPosition },
): Promise<ToolResult<{ list_id: string }>> {
  const { list_id } = input;
  return ctx.writes.run(async () => {
    const order = await listOrder(ctx, input);
    if (!order.ok) return order;
    const r = await applyStandalone(ctx, { op: "list.appearance", list: list_id, order: order.value });
    return r.ok ? ok({ list_id }) : err("list_not_found", { list_id });
  });
}

export function createListGroup(
  ctx: OpsContext,
  input: { name: string; sid?: string; position?: SidebarPosition },
): Promise<ToolResult<{ group_id: string }>> {
  return ctx.writes.run(async () => {
    const order = await topLevelOrder(ctx, null, input.position ?? { kind: "top" }, true);
    if (!order.ok) return order;
    const r = await applyStandalone(ctx, { op: "list_group.create", sid: input.sid ?? mintSid(), name: input.name, order: order.value });
    if (!r.ok) return err(r.reason === "sid_in_use" ? "sid_in_use" : "invalid_field", { field: r.field ?? "sid" });
    return ok({ group_id: r.key });
  });
}

export function renameListGroup(ctx: OpsContext, input: { group_id: string; name: string }): Promise<ToolResult<{ group_id: string }>> {
  const { group_id } = input;
  return ctx.writes.run(async () => {
    const r = await applyStandalone(ctx, { op: "list_group.update", group: group_id, name: input.name });
    return r.ok ? ok({ group_id }) : err("list_group_not_found", { group_id });
  });
}

export function reorderListGroup(
  ctx: OpsContext,
  input: { group_id: string; position: SidebarPosition },
): Promise<ToolResult<{ group_id: string }>> {
  const { group_id } = input;
  return ctx.writes.run(async () => {
    const order = await topLevelOrder(ctx, group_id, input.position, true);
    if (!order.ok) return order;
    const r = await applyStandalone(ctx, { op: "list_group.update", group: group_id, order: order.value });
    return r.ok ? ok({ group_id }) : err("list_group_not_found", { group_id });
  });
}

// The group's lists move to the top level and keep their order (applyStandalone).
export function deleteListGroup(ctx: OpsContext, input: { group_id: string }): Promise<ToolResult<{ group_id: string }>> {
  const { group_id } = input;
  return ctx.writes.run(async () => {
    const r = await applyStandalone(ctx, { op: "list_group.delete", group: group_id });
    return r.ok ? ok({ group_id }) : err("list_group_not_found", { group_id });
  });
}

// Attachment bytes behind the deleted rows stay in the blob store until the
// daily sweep, which keeps only blobs the index still names.
// `only_if_empty`: refuse (list_not_empty) while the index holds any task in it.
export function deleteList(ctx: OpsContext, input: { list_id: string; only_if_empty?: boolean }): Promise<ToolResult<{ list_id: string }>> {
  const { list_id } = input;
  return ctx.writes.run(async () => {
    if (await isDefault(ctx, list_id)) {
      return err("method_not_allowed", { list_id, hint: "The default list (wellknownListName: 'defaultList') cannot be deleted." });
    }
    if (input.only_if_empty && (await ctx.index.listHasTasks(list_id))) return err("list_not_empty", { list_id });
    const r = await applyStandalone(ctx, { op: "list.delete", list: list_id });
    return r.ok ? ok({ list_id }) : err("list_not_found", { list_id });
  });
}
