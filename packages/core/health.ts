// GET /health for both hosts. Healthy means the index answers and runs the
// source SYNC_SOURCE asks for. A stored source that disagrees means no sync
// is running; an index that can't answer (a Durable Object error, say) means
// nothing can be served. Both answer 503 with a named error instead of
// throwing out of the request.
import { log } from "./log";
import { ownerIndex } from "./owner-index";
import type { AppEnv } from "./ports";
import { VERSION } from "./version";

// extra: fields a host adds to every answer (the Node host adds host: "node").
export async function healthResponse(env: AppEnv, extra: Record<string, string> = {}): Promise<Response> {
  const base = { service: "mstodo-mcp", version: VERSION, ...extra };
  let source;
  try {
    source = await ownerIndex(env).syncSource();
  } catch (e) {
    log.error("health_index_unavailable", { error: String(e) });
    return Response.json({ ok: false, ...base, error: "index_unavailable" }, { status: 503 });
  }
  if (source.mismatch) {
    return Response.json(
      { ok: false, ...base, error: "sync_source_mismatch", stored: source.stored, configured: source.configured },
      { status: 503 },
    );
  }
  return Response.json({ ok: true, ...base, source: source.stored });
}
