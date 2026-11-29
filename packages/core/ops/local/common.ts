// What the local op forms share (ops/local/*). A local op writes the index
// alone through IndexCore.applyLocal, in one transaction, and builds its result
// from the stored row, so it returns the same ToolResult shape as its Graph
// form and the surfaces format both alike.
import type { SubstrateTask } from "../../graph/substrate-client";
import type { LocalChange, LocalResult } from "../../index/local-writes";
import type { TaskRow } from "../../index/sql";
import type { OpsContext } from "../context";

// A sid for a row the op creates without one from its caller (an MCP create):
// 32 lowercase hex characters, the form the index triggers mint.
export const mintSid = (): string => crypto.randomUUID().replaceAll("-", "");

// applyLocal refuses with not_local when the stored source isn't local. The
// caller read the source moments ago, so that is the server's trouble, not a
// refusal the edit can act on: it propagates as an error.
export async function applyLocal(ctx: OpsContext, change: LocalChange): Promise<Exclude<LocalResult, { reason: "not_local" }>> {
  const r = await ctx.index.applyLocal(change);
  if (!r.ok && r.reason === "not_local") throw new Error("not_local: the index's stored source is not local");
  return r as Exclude<LocalResult, { reason: "not_local" }>;
}

// A task row as the Substrate echo the My Day and reorder ops return. Status
// and importance are Graph-cased here; the fields Substrate would carry and the
// index doesn't keep are left out.
export function rowToSubstrateTask(r: TaskRow): SubstrateTask {
  return {
    Id: r.task_id,
    Subject: r.title,
    ParentFolderId: r.list_id,
    CommittedDay: r.committed_day,
    PostponedDay: r.postponed_day,
    OrderDateTime: r.order_datetime,
    CommittedOrder: r.committed_order,
    Status: r.status,
    Importance: r.importance,
  };
}
