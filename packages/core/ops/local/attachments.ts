// Attachments in local mode: the bytes are in the blob store and nowhere else,
// and the index row is what makes them an attachment. There is no Graph
// attachFile; a row and its blob are written together, or neither stays.
// These take the pair of env and index the HTTP routes and the MCP tools both
// have, not an OpsContext, because the routes build none.
import { attachmentBlobKey } from "../../blobs";
import { log } from "../../log";
import type { AppEnv, IndexBackend } from "../../ports";
import { err, ok, type ToolResult } from "../result";
import { mintSid } from "./common";

type Deps = { env: Pick<AppEnv, "BLOBS">; index: Pick<IndexBackend, "applyLocal" | "attachmentBlobRef"> };

// Files the bytes under a new row. The row first, then the bytes; a failed put
// takes the row back out, so a row never names bytes that were not stored.
// sid: the app's, for an idempotent upload; otherwise one is minted. The row is
// keyed by its sid (entity_map.graph_id holds the same value).
export async function addAttachment(
  { env, index }: Deps,
  a: { task_id: string; sid?: string; name: string; bytes: Uint8Array; content_type: string },
): Promise<ToolResult<{ sid: string; size: number }>> {
  const blobs = env.BLOBS;
  if (!blobs) return err("attachments_unavailable");
  const sid = a.sid ?? mintSid();
  const r = await index.applyLocal({
    op: "attachment.create", sid, task: a.task_id, name: a.name, size: a.bytes.byteLength, content_type: a.content_type,
  });
  if (!r.ok) {
    if (r.reason === "not_found") return err("task_not_found", { task_id: a.task_id });
    if (r.reason === "sid_in_use") return err("sid_in_use");
    return err(r.reason);
  }
  try {
    await blobs.put(attachmentBlobKey(sid), a.bytes, { httpMetadata: { contentType: a.content_type } });
  } catch (e) {
    log.error("blob_put_failed", { attachment: sid, error: String(e) });
    const undone = await index.applyLocal({ op: "attachment.delete", attachment: sid }).catch((x: unknown) => ({ ok: false as const, reason: String(x) }));
    if (!undone.ok) log.error("attachment_rollback_failed", { attachment: sid, reason: undone.reason });
    return err("blob_store_failed");
  }
  return ok({ sid, size: a.bytes.byteLength });
}

// Removes the row, then its bytes. A blob left by a failure stays until the
// sweep, which keeps only blobs whose row exists.
export async function removeAttachment({ env, index }: Deps, attachment_id: string): Promise<ToolResult<{ attachment_id: string }>> {
  const ref = await index.attachmentBlobRef(attachment_id);
  const r = await index.applyLocal({ op: "attachment.delete", attachment: attachment_id });
  if (!r.ok) return r.reason === "not_found" ? err("attachment_not_found", { attachment_id }) : err(r.reason);
  if (ref) {
    await env.BLOBS?.delete(attachmentBlobKey(ref.sid)).catch((e: unknown) =>
      log.warn("blob_delete_failed", { attachment: ref.sid, error: String(e) }),
    );
  }
  return ok({ attachment_id });
}
