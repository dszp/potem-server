// A stand-in for the server Worker's AdapterApi entrypoint, bound as SERVER
// in the adapter tests (vitest.config.ts). It answers 204 to everything under
// /api/v1 and records each request; a test reads the record at /__log,
// clears it at /__reset and holds every answer for N ms with /__delay?ms=N. Plain JavaScript because the pool takes it as source.
import { WorkerEntrypoint } from "cloudflare:workers";

const log = [];
let delayMs = 0;

export class AdapterApi extends WorkerEntrypoint {
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/__log") return Response.json(log);
    if (url.pathname === "/__reset") {
      log.length = 0;
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/__delay") {
      delayMs = Number(url.searchParams.get("ms") ?? 0);
      return new Response(null, { status: 204 });
    }
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    log.push({ method: req.method, path: url.pathname, authorization: req.headers.get("authorization"), body: await req.text() });
    return new Response(null, { status: 204 });
  }
}

export default {
  fetch() {
    return new Response("stand-in");
  },
};
