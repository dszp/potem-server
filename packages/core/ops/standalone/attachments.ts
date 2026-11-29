// Attachments in standalone mode: the bytes are in the blob store and nowhere else,
// and the index row is what makes them an attachment. There is no Graph
// attachFile; a row and its blob are written together, or neither stays.
// These take the pair of env and index the HTTP routes and the MCP tools both
// have, not an OpsContext, because the routes build none.
import { attachmentBlobKey } from "../../blobs";
import { log } from "../../log";
import type { AppEnv, IndexBackend } from "../../ports";
import { err, ok, type ToolResult } from "../result";
import { mintSid } from "./common";

type Deps = { env: Pick<AppEnv, "BLOBS">; index: Pick<IndexBackend, "applyStandalone" | "attachmentBlobRef" | "resolveSids"> };

// Stores the bytes, then writes the row. Bytes first, so no pull ever sees an
// attachment created and then removed, and a failed put leaves nothing behind
// (the sid stays free for the retry). A row that can't be written takes its
// bytes back out; the sweep's grace period covers a crash between the two.
// The sid is checked free before the put, so the put can't overwrite another
// attachment's bytes; a caller whose sid is not unique by construction holds
// the write lease across this call.
// sid: the app's, for an idempotent upload; otherwise one is minted. The row is
// keyed by its sid (entity_map.graph_id holds the same value).
export async function addAttachment(
  { env, index }: Deps,
  a: { task_id: string; sid?: string; name: string; bytes: Uint8Array; content_type: string },
): Promise<ToolResult<{ sid: string; size: number }>> {
  const blobs = env.BLOBS;
  if (!blobs) return err("attachments_unavailable");
  const sid = a.sid ?? mintSid();
  const claimed = (await index.resolveSids([{ kind: "attachment", sid }]))[`attachment:${sid}`];
  if (claimed?.graph_id) return err("sid_in_use");
  try {
    await blobs.put(attachmentBlobKey(sid), a.bytes, { httpMetadata: { contentType: a.content_type } });
  } catch (e) {
    log.error("blob_put_failed", { attachment: sid, error: String(e) });
    return err("blob_store_failed");
  }
  const r = await index.applyStandalone({
    op: "attachment.create", sid, task: a.task_id, name: a.name, size: a.bytes.byteLength, content_type: a.content_type,
  });
  if (!r.ok) {
    // sid_in_use here means another writer took the sid after the check: the
    // bytes under that key are theirs now.
    if (r.reason !== "sid_in_use") {
      await blobs.delete(attachmentBlobKey(sid)).catch((e: unknown) =>
        log.warn("blob_delete_failed", { attachment: sid, error: String(e) }),
      );
    }
    if (r.reason === "not_found") return err("task_not_found", { task_id: a.task_id });
    return err(r.reason);
  }
  return ok({ sid, size: a.bytes.byteLength });
}

// Removes the row, then its bytes. A blob left by a failure stays until the
// sweep, which keeps only blobs whose row exists.
export async function removeAttachment({ env, index }: Deps, attachment_id: string): Promise<ToolResult<{ attachment_id: string }>> {
  const ref = await index.attachmentBlobRef(attachment_id);
  const r = await index.applyStandalone({ op: "attachment.delete", attachment: attachment_id });
  if (!r.ok) return r.reason === "not_found" ? err("attachment_not_found", { attachment_id }) : err(r.reason);
  if (ref) {
    await env.BLOBS?.delete(attachmentBlobKey(ref.sid)).catch((e: unknown) =>
      log.warn("blob_delete_failed", { attachment: ref.sid, error: String(e) }),
    );
  }
  return ok({ attachment_id });
}
