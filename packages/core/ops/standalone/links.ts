// Standalone forms of ops/links.ts: the same names and signatures, writing the index
// alone. A link keeps its url, title, application name and external id.
import type { LinkedResource } from "../../graph/types";
import type { OpsContext } from "../context";
import { linkRefusal, type LinkResult } from "../links";
import { err, ok, type ToolResult } from "../result";
import { applyStandalone, mintSid } from "./common";
import { rowToLink } from "./reads";

async function storedLink(ctx: OpsContext, task_id: string, link_id: string): Promise<LinkedResource | null> {
  const r = (await ctx.index.getLinkedResources(task_id)).find((l) => l.link_id === link_id);
  return r ? rowToLink(r) : null;
}

// The link, when it belongs to that task in that list.
async function linkIn(ctx: OpsContext, list_id: string, task_id: string, link_id: string): Promise<boolean> {
  const parent = await ctx.index.findParentOf("link", link_id);
  return !!parent && parent.task_id === task_id && parent.list_id === list_id;
}

export function createLink(
  ctx: OpsContext,
  input: {
    list_id: string;
    task_id: string;
    application_name: string;
    display_name?: string;
    external_id?: string;
    web_url?: string;
    sid?: string;
  },
): Promise<ToolResult<LinkResult>> {
  const { list_id, task_id } = input;
  return ctx.writes.run(async () => {
    const task = await ctx.index.getTaskRow(task_id);
    if (!task || task.list_id !== list_id) return err("task_not_found", { list_id, task_id });
    const refused = await linkRefusal(ctx, { list_id, task_id, external_id: input.external_id, existing: false });
    if (refused) return refused;
    const r = await applyStandalone(ctx, {
      op: "link.create", sid: input.sid ?? mintSid(), task: task_id, url: input.web_url ?? "", title: input.display_name ?? "",
      application_name: input.application_name,
      ...(input.external_id !== undefined ? { external_id: input.external_id } : {}),
    });
    if (!r.ok) return r.reason === "sid_in_use" ? err("sid_in_use", { list_id, task_id }) : err("task_not_found", { list_id, task_id });
    const linked_resource = await storedLink(ctx, task_id, r.key);
    return linked_resource ? ok({ list_id, task_id, linked_resource }) : err("task_not_found", { list_id, task_id });
  });
}

// A null url is written as empty; a null external id clears it.
export function updateLink(
  ctx: OpsContext,
  input: {
    list_id: string;
    task_id: string;
    resource_id: string;
    application_name?: string;
    display_name?: string;
    external_id?: string | null;
    web_url?: string | null;
  },
): Promise<ToolResult<LinkResult>> {
  const { list_id, task_id, resource_id } = input;
  return ctx.writes.run(async () => {
    if (!(await linkIn(ctx, list_id, task_id, resource_id))) return err("linked_resource_not_found", { list_id, task_id, resource_id });
    const refused = await linkRefusal(ctx, { list_id, task_id, external_id: input.external_id, existing: true });
    if (refused) return refused;
    const r = await applyStandalone(ctx, {
      op: "link.update",
      link: resource_id,
      ...(input.web_url !== undefined ? { url: input.web_url ?? "" } : {}),
      ...(input.display_name !== undefined ? { title: input.display_name } : {}),
      ...(input.application_name !== undefined ? { application_name: input.application_name } : {}),
      ...(input.external_id !== undefined ? { external_id: input.external_id } : {}),
    });
    const linked_resource = r.ok ? await storedLink(ctx, task_id, resource_id) : null;
    return linked_resource ? ok({ list_id, task_id, linked_resource }) : err("linked_resource_not_found", { list_id, task_id, resource_id });
  });
}

export function deleteLink(
  ctx: OpsContext,
  input: { list_id: string; task_id: string; resource_id: string },
): Promise<ToolResult<{ list_id: string; task_id: string; resource_id: string }>> {
  const { list_id, task_id, resource_id } = input;
  return ctx.writes.run(async () => {
    if (!(await linkIn(ctx, list_id, task_id, resource_id))) return err("linked_resource_not_found", { list_id, task_id, resource_id });
    const refused = await linkRefusal(ctx, { list_id, task_id, existing: true });
    if (refused) return refused;
    const r = await applyStandalone(ctx, { op: "link.delete", link: resource_id });
    return r.ok ? ok({ list_id, task_id, resource_id }) : err("linked_resource_not_found", { list_id, task_id, resource_id });
  });
}
