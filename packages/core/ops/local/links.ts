// Local forms of ops/links.ts: the same names and signatures, writing the index
// alone. The index keeps a link's url and title; the application name and
// external id the Graph form sends have nowhere to go yet, so a link made here
// carries neither.
import type { LinkedResource } from "../../graph/types";
import type { OpsContext } from "../context";
import type { LinkResult } from "../links";
import { err, ok, type ToolResult } from "../result";
import { applyLocal, mintSid } from "./common";

async function storedLink(ctx: OpsContext, task_id: string, link_id: string): Promise<LinkedResource | null> {
  const r = (await ctx.index.getLinkedResources(task_id)).find((l) => l.link_id === link_id);
  if (!r) return null;
  const link: LinkedResource = { id: r.link_id, displayName: r.display_name ?? undefined, webUrl: r.web_url };
  if (r.application_name) link.applicationName = r.application_name;
  if (r.external_id) link.externalId = r.external_id;
  return link;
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
    const r = await applyLocal(ctx, {
      op: "link.create", sid: input.sid ?? mintSid(), task: task_id, url: input.web_url ?? "", title: input.display_name ?? "",
    });
    if (!r.ok) return r.reason === "sid_in_use" ? err("sid_in_use", { list_id, task_id }) : err("task_not_found", { list_id, task_id });
    const linked_resource = await storedLink(ctx, task_id, r.key);
    return linked_resource ? ok({ list_id, task_id, linked_resource }) : err("task_not_found", { list_id, task_id });
  });
}

// Only url and title are stored: a null url is written as empty, and the
// application name and external id are dropped.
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
    const r = await applyLocal(ctx, {
      op: "link.update",
      link: resource_id,
      ...(input.web_url !== undefined ? { url: input.web_url ?? "" } : {}),
      ...(input.display_name !== undefined ? { title: input.display_name } : {}),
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
    const r = await applyLocal(ctx, { op: "link.delete", link: resource_id });
    return r.ok ? ok({ list_id, task_id, resource_id }) : err("linked_resource_not_found", { list_id, task_id, resource_id });
  });
}
