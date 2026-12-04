// The Ninety adapter Worker. It has no public surface: the default export has
// only `scheduled`, there is no `fetch` handler, and the deployment kind
// "adapter" refuses workers.dev, preview URLs, routes, custom domains and a
// base_url. The relay is the named entrypoint NinetyRelay, which the server
// reaches through its service binding; that binding is the authentication, so
// nothing in the request identifies the caller.
import { WorkerEntrypoint } from "cloudflare:workers";
import type { Logger } from "@potem/adapters/ninety/ports";
import { guardRelay } from "@potem/adapters/ninety/relay-guard";
import type { AdapterEnv } from "./state-do";

export { NinetyAdapterState } from "./state-do";

// One object for the whole adapter (see state-do.ts).
const ADAPTER_OBJECT = "ninety";
const state = (env: AdapterEnv) => env.NINETY_STATE.get(env.NINETY_STATE.idFromName(ADAPTER_OBJECT));

const log: Logger = (event, fields) => console.info(JSON.stringify({ event, ...fields }));

export class NinetyRelay extends WorkerEntrypoint<AdapterEnv> {
  // The request, abort signal included, goes to the object as it came. A
  // failure reaching the object is answered and logged like a relay failure.
  override fetch(req: Request): Promise<Response> {
    return guardRelay((r) => state(this.env).fetch(r), log)(req);
  }
}

export default {
  // Each minute; `tick` honours the owner's poll_minutes itself.
  async scheduled(_controller: ScheduledController, env: AdapterEnv): Promise<void> {
    await state(env).tick(new Date());
  },
};
