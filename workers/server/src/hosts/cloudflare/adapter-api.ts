// The adapter entry on Cloudflare: a named WorkerEntrypoint that an adapter
// Worker reaches through a service binding to this Worker. It has no route on
// the public hostname; the public /api/v1 refuses adapter credentials
// (core/adapters/auth.ts).
import { WorkerEntrypoint } from "cloudflare:workers";
import { handleAdapterApi } from "@potem/core/adapters/auth";
import { appEnv } from "./env";

export class AdapterApi extends WorkerEntrypoint<Env> {
  override fetch(req: Request): Promise<Response> {
    return handleAdapterApi(req, appEnv(this.env), this.ctx);
  }
}
