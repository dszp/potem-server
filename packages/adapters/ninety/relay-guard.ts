// What a host's relay entry answers when the adapter's relay throws. relay
// lets an unexpected error through (it could carry request or settings
// content in its message), so the host answers a fixed body and logs only
// the error's name; the server turns a 500 into adapter_bad_response.

import type { Logger } from "./ports";

export function guardRelay(relay: (req: Request) => Promise<Response>, log: Logger): (req: Request) => Promise<Response> {
  return async (req) => {
    try {
      return await relay(req);
    } catch (e) {
      log("relay_failed", { error: e instanceof Error ? e.name : "unknown" });
      return new Response(JSON.stringify({ error: "relay_failed" }), {
        status: 500,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
  };
}
