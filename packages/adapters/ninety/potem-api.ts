// PotemApi over HTTP: the server's /api/v1 as the adapter reaches it, through
// the adapter door (the AdapterApi entrypoint on Cloudflare, the handler's
// adapterApi in the Node process), with the adapter's credential. Both hosts
// hand it their transport as `send`; nothing here knows which one it is.

import type { FeedPage, FeedTask, Mutation, MutationResult, PotemApi } from "./ports";

// The server answered 401 to the adapter's credential: the owner removed the
// adapter on the server alone, or replaced the credential. Nothing the
// adapter sends will work until the owner enables it again, so the caller
// stops and reports instead of retrying.
export class CredentialRevoked extends Error {
  constructor() {
    super("credential_revoked");
    this.name = "CredentialRevoked";
  }
}

// Any other answer the adapter can't use. `code` is the server's error string
// when it sent one.
export class PotemError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`potem_${status}_${code}`);
    this.name = "PotemError";
  }
}

export interface PotemApiOptions {
  send: (req: Request) => Promise<Response>;
  credential: string;
  // Only the path is routed; the origin fills the Request URL.
  origin?: string;
  // Identifies the adapter's batches in the server's mutation log.
  clientId?: string;
}

export function createPotemApi(o: PotemApiOptions): PotemApi {
  const origin = (o.origin ?? "https://potem.invalid").replace(/\/+$/, "");
  const clientId = o.clientId ?? "ninety-adapter";

  async function call(method: string, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = { authorization: `Bearer ${o.credential}`, accept: "application/json" };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const res = await o.send(new Request(`${origin}/api/v1${path}`, init));
    if (res.status === 401) {
      await res.body?.cancel();
      throw new CredentialRevoked();
    }
    return res;
  }

  async function fail(res: Response): Promise<never> {
    let code = "error";
    try {
      const b = (await res.json()) as { error?: unknown };
      if (typeof b.error === "string") code = b.error;
    } catch {
      // Not JSON: the status says enough.
    }
    throw new PotemError(res.status, code);
  }

  async function json<T>(res: Response): Promise<T> {
    if (!res.ok) return fail(res);
    try {
      return (await res.json()) as T;
    } catch {
      throw new PotemError(res.status, "bad_json");
    }
  }

  return {
    async changes(cursor) {
      // scope=all: the adapter keeps completed tasks it owns, however old.
      const q = new URLSearchParams({ scope: "all" });
      if (cursor !== null) q.set("cursor", cursor);
      const res = await call("GET", `/sync/changes?${q.toString()}`);
      if (res.status === 410) {
        await res.body?.cancel();
        return { reset: true };
      }
      return json<FeedPage>(res);
    },
    async mutate(batch: Mutation[]) {
      const res = await call("POST", "/sync/mutations", { client_id: clientId, mutations: batch });
      return (await json<{ results: MutationResult[] }>(res)).results;
    },
    async task(sid) {
      const res = await call("GET", `/tasks/${encodeURIComponent(sid)}`);
      if (res.status === 404) {
        await res.body?.cancel();
        return null;
      }
      return (await json<{ data: FeedTask }>(res)).data;
    },
    async info() {
      const b = await json<{ sub_resources: boolean; backfill_remaining: number }>(await call("GET", "/adapter/self"));
      // A missing count reads as work left, so a malformed answer never opens a list.
      const remaining = typeof b.backfill_remaining === "number" && Number.isFinite(b.backfill_remaining) ? b.backfill_remaining : 1;
      return { sub_resources: b.sub_resources === true, backfill_remaining: remaining };
    },
    async reportSelf(s) {
      const res = await call("PUT", "/adapter/self", s);
      if (!res.ok) return fail(res);
      await res.body?.cancel();
    },
  };
}
