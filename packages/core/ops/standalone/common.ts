// What the standalone op forms share (ops/standalone/*). A standalone op writes the index
// alone through IndexCore.applyStandalone, in one transaction, and builds its result
// from the stored row, so it returns the same ToolResult shape as its Graph
// form and the surfaces format both alike.
import type { SubstrateTask } from "../../graph/substrate-client";
import type { StandaloneChange, StandaloneResult } from "../../index/standalone-writes";
import type { TaskRow } from "../../index/sql";
import type { OpsContext } from "../context";

// A sid for a row the op creates without one from its caller (an MCP create):
// 32 lowercase hex characters, the form the index triggers mint.
export const mintSid = (): string => crypto.randomUUID().replaceAll("-", "");

// applyStandalone refuses with not_standalone when the stored source isn't standalone. The
// caller read the source moments ago, so that is the server's trouble, not a
// refusal the edit can act on: it propagates as an error.
export async function applyStandalone(ctx: OpsContext, change: StandaloneChange): Promise<Exclude<StandaloneResult, { reason: "not_standalone" }>> {
  const r = await ctx.index.applyStandalone(change);
  if (!r.ok && r.reason === "not_standalone") throw new Error("not_standalone: the index's stored source is not standalone");
  return r as Exclude<StandaloneResult, { reason: "not_standalone" }>;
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
