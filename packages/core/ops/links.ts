import { LinkedResourceSchema, type LinkedResource } from "../graph/types";
import { createLinkedResource, getTaskWithSubresources } from "../graph/todo-resources";
import { bestEffort, isGraphNotFound, reserveSid, type OpsContext } from "./context";
import { err, ok, type ToolErr, type ToolResult } from "./result";
import * as standalone from "./standalone/links";
import { refusesExternalId } from "../adapters/mark";
import { parseAdapters } from "../adapters/registry";

// link.create / link.update / link.delete (docs/SYNC-API.md section 5.2). To Do
// allows one linked resource per task. The index write-throughs keep a just-
// written link addressable by its sid, with the checklist cache on or off; the
// per-task sub-resource scan (cache on only) stays the authority.

const linkUrl = (listId: string, taskId: string, resourceId: string) =>
  `https://graph.microsoft.com/v1.0/me/todo/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}/linkedResources/${encodeURIComponent(resourceId)}`;

async function cacheUpsert(ctx: OpsContext, taskId: string, listId: string, link: LinkedResource): Promise<void> {
  await bestEffort("index_upsert_linked_resource_failed", { task_id: taskId }, () =>
    ctx.index.upsertLinkedResource(taskId, listId, link),
  );
}

export type LinkResult = { list_id: string; task_id: string; linked_resource: LinkedResource };

// The guards on every link write, by every writer and in both modes, run under
// the lease. Only an adapter may store an external_id with an adapter's prefix,
// and only its own (adapter_reserved_prefix), so no other writer can make a
// link look like a mark. A link on a task an adapter owns (task_source) is that
// adapter's alone to change or delete (adapter_owned_link), so the owner can't
// break the mark that lets the adapter find its task. `existing`: the write
// changes or deletes a link the task already has.
export async function linkRefusal(
  ctx: OpsContext,
  input: { list_id: string; task_id: string; external_id?: string | null; existing: boolean },
): Promise<ToolErr | null> {
  const { list_id, task_id } = input;
  const v = input.external_id;
  // Only a value with a colon can carry a prefix; ADAPTERS is read only then.
  if (v != null && v.includes(":") && refusesExternalId(v, parseAdapters(ctx.env.ADAPTERS), ctx.adapter?.id)) {
    return err("adapter_reserved_prefix", { list_id, task_id });
  }
  if (input.existing) {
    const owner = await ctx.index.taskOwner(task_id);
    if (owner !== null && owner !== ctx.adapter?.id) return err("adapter_owned_link", { list_id, task_id });
  }
  return null;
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
    // The sync API's sid for the new link (see reserveSid).
    sid?: string;
  },
): Promise<ToolResult<LinkResult>> {
  if (ctx.source === "standalone") return standalone.createLink(ctx, input);
  const { list_id, task_id } = input;
  return ctx.writes.run(async () => {
    const refused = await linkRefusal(ctx, { list_id, task_id, external_id: input.external_id, existing: false });
    if (refused) return refused;
    try {
      const linked_resource = await createLinkedResource(ctx.graph, list_id, task_id, {
        applicationName: input.application_name,
        displayName: input.display_name,
        externalId: input.external_id,
        webUrl: input.web_url,
      });
      await reserveSid(ctx, "link", input.sid, linked_resource.id);
      await cacheUpsert(ctx, task_id, list_id, linked_resource);
      return ok({ list_id, task_id, linked_resource });
    } catch (e) {
      if (isGraphNotFound(e)) return err("task_not_found", { list_id, task_id });
      throw e;
    }
  });
}

// Ambiguous-create recovery (docs/SYNC-API.md section 5.4): the sync API
// creates a link with its sid as the externalId, so a retry finds what an
// earlier attempt made by that exact value.
export async function findCreatedLinks(
  ctx: OpsContext,
  input: { list_id: string; task_id: string; sid: string },
): Promise<LinkedResource[]> {
  // A standalone create is atomic: there is never an earlier attempt to find.
  if (ctx.source === "standalone") return [];
  const task = await getTaskWithSubresources(ctx.graph, input.list_id, input.task_id);
  const found = (task.linkedResources ?? []).filter((l) => l.externalId === input.sid);
  if (found.length === 1) {
    await reserveSid(ctx, "link", input.sid, found[0].id);
    await cacheUpsert(ctx, input.task_id, input.list_id, found[0]);
  }
  return found;
}

// Only supplied fields change; null clears external_id / web_url.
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
  if (ctx.source === "standalone") return standalone.updateLink(ctx, input);
  const { list_id, task_id, resource_id } = input;
  const body: Record<string, unknown> = {};
  if (input.application_name !== undefined) body.applicationName = input.application_name;
  if (input.display_name !== undefined) body.displayName = input.display_name;
  if (input.external_id !== undefined) body.externalId = input.external_id;
  if (input.web_url !== undefined) body.webUrl = input.web_url;
  return ctx.writes.run(async () => {
    const refused = await linkRefusal(ctx, { list_id, task_id, external_id: input.external_id, existing: true });
    if (refused) return refused;
    try {
      const linked_resource = await ctx.graph.patchJson(linkUrl(list_id, task_id, resource_id), body, LinkedResourceSchema);
      await cacheUpsert(ctx, task_id, list_id, linked_resource);
      return ok({ list_id, task_id, linked_resource });
    } catch (e) {
      if (isGraphNotFound(e)) return err("linked_resource_not_found", { list_id, task_id, resource_id });
      throw e;
    }
  });
}

export function deleteLink(
  ctx: OpsContext,
  input: { list_id: string; task_id: string; resource_id: string },
): Promise<ToolResult<{ list_id: string; task_id: string; resource_id: string }>> {
  if (ctx.source === "standalone") return standalone.deleteLink(ctx, input);
  const { list_id, task_id, resource_id } = input;
  return ctx.writes.run(async () => {
    const refused = await linkRefusal(ctx, { list_id, task_id, existing: true });
    if (refused) return refused;
    try {
      await ctx.graph.deleteResource(linkUrl(list_id, task_id, resource_id));
      await bestEffort("index_delete_linked_resource_failed", { task_id }, () => ctx.index.deleteLinkedResource(task_id, resource_id));
      return ok({ list_id, task_id, resource_id });
    } catch (e) {
      if (isGraphNotFound(e)) return err("linked_resource_not_found", { list_id, task_id, resource_id });
      throw e;
    }
  });
}

// Replaces a task's link with a new one (Graph: delete, then create), keeping
// the old link's sid on the new one: adoption when Graph won't PATCH a link's
// externalId (sync/executor.ts). A link already gone is just created, so a
// retry after a delete whose create failed finishes the job from `web_url`.
// Graph mode only: the standalone index changes a link in place.
export function replaceLink(
  ctx: OpsContext,
  input: {
    list_id: string;
    task_id: string;
    resource_id: string;
    sid: string;
    application_name: string;
    display_name?: string;
    external_id: string;
    web_url: string;
  },
): Promise<ToolResult<LinkResult>> {
  const { list_id, task_id, resource_id } = input;
  return ctx.writes.run(async () => {
    const refused = await linkRefusal(ctx, { list_id, task_id, external_id: input.external_id, existing: true });
    if (refused) return refused;
    try {
      await ctx.graph.deleteResource(linkUrl(list_id, task_id, resource_id));
    } catch (e) {
      if (!isGraphNotFound(e)) throw e;
    }
    let linked_resource: LinkedResource;
    try {
      linked_resource = await createLinkedResource(ctx.graph, list_id, task_id, {
        applicationName: input.application_name,
        displayName: input.display_name,
        externalId: input.external_id,
        webUrl: input.web_url,
      });
    } catch (e) {
      if (isGraphNotFound(e)) return err("task_not_found", { list_id, task_id });
      throw e;
    }
    // The sid moves before the new link reaches the mirror, so the insert
    // trigger never mints it one.
    await bestEffort("index_move_link_sid_failed", { task_id }, async () => {
      if (!(await ctx.index.moveSid("link", input.sid, resource_id, linked_resource.id))) throw new Error("sid_not_moved");
    });
    await bestEffort("index_delete_linked_resource_failed", { task_id }, () => ctx.index.deleteLinkedResource(task_id, resource_id));
    await cacheUpsert(ctx, task_id, list_id, linked_resource);
    return ok({ list_id, task_id, linked_resource });
  });
}
