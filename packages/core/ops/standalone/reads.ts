// Reads in standalone mode: a task and its steps, links and attachments built from
// the index in the shapes Graph returns them, so the MCP read tools format both
// modes alike. Nothing here calls Microsoft.
import { compareOrderDateTimeDesc } from "../../graph/substrate-client";
import type { Attachment, ChecklistItem, LinkedResource, TodoTask } from "../../graph/types";
import { epochToIso, rowToTask, type ChecklistItemRow, type TaskRow } from "../../index/sql";
import type { IndexBackend } from "../../ports";

export type StepRow = ChecklistItemRow & { order_datetime?: string | null };
type LinkRow = Awaited<ReturnType<IndexBackend["getLinkedResources"]>>[number];
type AttachmentRow = Awaited<ReturnType<IndexBackend["getAttachments"]>>[number];

export const rowToItem = (r: StepRow): ChecklistItem => ({
  id: r.item_id,
  displayName: r.display_name ?? undefined,
  isChecked: !!r.is_checked,
  createdDateTime: epochToIso(r.created_at),
  checkedDateTime: epochToIso(r.checked_at) ?? null,
});

export function rowToLink(r: LinkRow): LinkedResource {
  const link: LinkedResource = { id: r.link_id, displayName: r.display_name ?? undefined, webUrl: r.web_url };
  if (r.application_name) link.applicationName = r.application_name;
  if (r.external_id) link.externalId = r.external_id;
  return link;
}

// Graph's attachment collection omits contentBytes; so does this.
function rowToAttachment(r: AttachmentRow): Attachment {
  const a = {
    "@odata.type": r.kind === "reference" ? "#microsoft.graph.taskReferenceAttachment" : "#microsoft.graph.taskFileAttachment",
    id: r.attachment_id,
    name: r.name ?? undefined,
    contentType: r.content_type,
    size: r.size ?? undefined,
    lastModifiedDateTime: epochToIso(r.modified_at),
  } as Attachment;
  for (const k of Object.keys(a) as Array<keyof Attachment>) if (a[k] === undefined) delete a[k];
  return a;
}

// The task row when it is in that list, else null: the Graph reads address a
// task through its list, and a task in another list is not found there.
export async function standaloneTaskIn(index: IndexBackend, list_id: string, task_id: string): Promise<TaskRow | null> {
  const row = await index.getTaskRow(task_id);
  return row && row.list_id === list_id ? row : null;
}

// A task's steps in creation order, as Graph lists them, each with its
// orderDateTime.
async function stepsByCreation(index: IndexBackend, task_id: string): Promise<Array<ChecklistItem & { orderDateTime: string | null }>> {
  const rows = (await index.getChecklistItems(task_id)) as StepRow[];
  return rows
    .slice()
    .sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0) || (a.item_id < b.item_id ? -1 : 1))
    .map((r) => ({ ...rowToItem(r), orderDateTime: r.order_datetime ?? null }));
}

// A task's steps in manual order: the order is kept in the index, so this list
// is always ordered. Steps nobody has moved (null order) follow in creation
// order, as To Do shows them.
export async function standaloneSteps(index: IndexBackend, task_id: string): Promise<Array<ChecklistItem & { orderDateTime: string | null }>> {
  return (await stepsByCreation(index, task_id)).sort((a, b) => compareOrderDateTimeDesc(a.orderDateTime, b.orderDateTime));
}

export async function standaloneLinks(index: IndexBackend, task_id: string): Promise<LinkedResource[]> {
  return (await index.getLinkedResources(task_id)).map(rowToLink);
}

export async function standaloneAttachments(index: IndexBackend, task_id: string): Promise<Attachment[]> {
  return (await index.getAttachments(task_id)).map(rowToAttachment);
}

// The task with its steps, links and attachments inline, as get_task's $expand
// returns it: steps in creation order, or with withOrder in manual order with
// each step's orderDateTime (include_checklist_order).
export async function standaloneTaskDetail(index: IndexBackend, row: TaskRow, withOrder: boolean): Promise<TodoTask> {
  const [steps, linkedResources, attachments] = await Promise.all([
    withOrder ? standaloneSteps(index, row.task_id) : stepsByCreation(index, row.task_id),
    standaloneLinks(index, row.task_id),
    standaloneAttachments(index, row.task_id),
  ]);
  return {
    ...rowToTask(row),
    checklistItems: withOrder ? steps : steps.map(({ orderDateTime: _o, ...item }) => item),
    linkedResources,
    attachments,
  };
}
