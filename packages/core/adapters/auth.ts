// The adapter entry: the only door that accepts adapter credentials (pad_).
//
// Two doors reach the /api/v1 routes. The public one (the OAuth front, both
// hosts) answers any pad_ bearer with 401 before Access, the resource server
// or the index see it (refusePublicAdapterToken), so a credential that leaks
// is worthless from the internet. This one, handleAdapterApi, is reached only
// through the server's named WorkerEntrypoint AdapterApi (Cloudflare: a service
// binding from the adapter Worker) or by an in-process call (Node). Nothing
// public reaches it, so it skips the OAuth front and Access; it accepts only a
// committed pad_ credential of an adapter listed in ADAPTERS, and an adapter
// reaches only ADAPTER_ROUTES.
import { log } from "../log";
import { ownerIndex } from "../owner-index";
import type { AppEnv } from "../ports";
import type { Props } from "../types";
import { API_PATH, dispatchApi, matchApiRoute } from "../api/router";
import type { BackgroundWork } from "../api/mutations";
import { json } from "../api/respond";
import { CREDENTIAL_PREFIX } from "./credentials";
import { AdaptersConfigError, parseAdapters } from "./registry";

// Who is calling an /api/v1 route: the owner, through an OAuth token whose
// grant passed the gate, or an adapter, through its credential.
export type Caller = { kind: "owner"; props: Partial<Props> | undefined } | { kind: "adapter"; adapterId: string };

// The host's ExecutionContext, or the Node host's stand-in: a batch keeps
// running after the caller goes away.
export type ExecutionContextLike = BackgroundWork;

// Every route an adapter may call, as `${method} ${path}` under /api/v1. The
// first three are router routes (api/router.ts API_ROUTES); /adapter/self has
// no handler yet (plan Task 9) and answers 404 until it does.
export const ADAPTER_ROUTES: readonly string[] = [
  "GET /sync/changes",
  "POST /sync/mutations",
  "GET /tasks/{sid}",
  "GET /adapter/self",
  "PUT /adapter/self",
];

const BEARER = /^Bearer\s+(\S+)$/i;

function bearer(req: Request | Headers): string | null {
  const headers = req instanceof Headers ? req : req.headers;
  return BEARER.exec(headers.get("authorization") ?? "")?.[1] ?? null;
}

// The public door's refusal: a 401 for any pad_ bearer, decided from the
// header alone (no index call, whatever ADAPTERS holds). Null for every other
// request.
export function refusePublicAdapterToken(headers: Headers): Response | null {
  if (!bearer(headers)?.startsWith(CREDENTIAL_PREFIX)) return null;
  log.warn("adapter_token_on_public_api", {});
  return unauthorized();
}

function unauthorized(): Response {
  return json({ error: "invalid_token" }, 401, { "www-authenticate": 'Bearer error="invalid_token"' });
}

export async function handleAdapterApi(req: Request, env: AppEnv, ctx: ExecutionContextLike): Promise<Response> {
  let known: string[];
  try {
    known = parseAdapters(env.ADAPTERS).map((a) => a.id);
  } catch (e) {
    if (!(e instanceof AdaptersConfigError)) throw e;
    log.error("adapters_config_invalid", { error: e.message });
    return json({ error: "invalid_configuration", detail: e.message }, 500);
  }
  // No adapters: this door doesn't exist, and the index is never asked.
  if (known.length === 0) return json({ error: "not_found" }, 404);

  const token = bearer(req);
  if (!token?.startsWith(CREDENTIAL_PREFIX)) return unauthorized();
  const index = ownerIndex(env);
  const adapterId = await index.adapterForCredential(token);
  // A credential of an adapter taken out of ADAPTERS stops working with it.
  if (!adapterId || !known.includes(adapterId)) return unauthorized();

  // Microsoft access is gone until the owner signs in again. Owners are
  // refused by the grant gate; an adapter gets 503, stops this tick and
  // changes nothing, and keeps its credential for the next one.
  if ((await index.authState()).reauth) return json({ error: "reauth_required", retry: true }, 503);

  const url = new URL(req.url);
  const path = url.pathname.startsWith(`${API_PATH}/`) ? url.pathname.slice(API_PATH.length) : null;
  const match = path === null ? null : matchApiRoute(req.method, path);
  const key = match && "route" in match ? `${req.method} ${match.route.path}` : `${req.method} ${path}`;
  if (path === null || !ADAPTER_ROUTES.includes(key)) return json({ error: "adapter_forbidden" }, 403);
  // An allowlisted route without a handler yet (/adapter/self).
  if (!match || !("route" in match)) return json({ error: "not_found" }, 404);
  return dispatchApi(req, env, { kind: "adapter", adapterId }, ctx);
}
