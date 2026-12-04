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
  // Each call's deadline, the answer's body included. A call past it is
  // aborted and fails as PotemError 503 `timeout`, which every caller
  // already takes as "try again later". A mutation batch cut off this way
  // is safe to resend: its ids are fixed.
  timeoutMs?: number;
  // POST /sync/mutations' deadline: a batch of 25 in Graph mode is 25
  // Graph writes, and cutting a normal one off each time would only make
  // the next pass resend it.
  mutationsTimeoutMs?: number;
}

export const POTEM_TIMEOUT_MS = 8000;
export const POTEM_MUTATIONS_TIMEOUT_MS = 30_000;

export function createPotemApi(o: PotemApiOptions): PotemApi {
  const origin = (o.origin ?? "https://potem.invalid").replace(/\/+$/, "");
  const clientId = o.clientId ?? "ninety-adapter";
  const timeoutMs = o.timeoutMs ?? POTEM_TIMEOUT_MS;
  const mutationsTimeoutMs = o.mutationsTimeoutMs ?? POTEM_MUTATIONS_TIMEOUT_MS;

  // The deadline of one call: its signal, and a promise that rejects when it passes.
  function deadline(ms: number): { signal: AbortSignal; late: Promise<never> } {
    const signal = AbortSignal.timeout(ms);
    const late = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new PotemError(503, "timeout")), { once: true }));
    late.catch(() => undefined);
    return { signal, late };
  }

  // A response with the deadline that its body is read under.
  type Answer = { res: Response; late: Promise<never> };

  async function call(method: string, path: string, body?: unknown, ms = timeoutMs): Promise<Answer> {
    const headers: Record<string, string> = { authorization: `Bearer ${o.credential}`, accept: "application/json" };
    const { signal, late } = deadline(ms);
    const init: RequestInit = { method, headers, signal };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res: Response;
    try {
      // Raced as well as passed on: a transport that ignores the signal still ends at the deadline.
      res = await Promise.race([o.send(new Request(`${origin}/api/v1${path}`, init)), late]);
    } catch (e) {
      if (signal.aborted) throw new PotemError(503, "timeout");
      throw e;
    }
    if (res.status === 401) {
      await res.body?.cancel().catch(() => undefined);
      throw new CredentialRevoked();
    }
    return { res, late };
  }

  async function fail({ res, late }: Answer): Promise<never> {
    let code = "error";
    try {
      const b = JSON.parse(await Promise.race([res.text(), late])) as { error?: unknown };
      if (typeof b.error === "string") code = b.error;
    } catch (e) {
      if (e instanceof PotemError) throw e;
      // Not JSON: the status says enough.
    }
    throw new PotemError(res.status, code);
  }

  async function json<T>(a: Answer): Promise<T> {
    if (!a.res.ok) return fail(a);
    let text: string;
    try {
      text = await Promise.race([a.res.text(), a.late]);
    } catch (e) {
      if (e instanceof PotemError) throw e;
      throw new PotemError(503, "timeout");
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new PotemError(a.res.status, "bad_json");
    }
  }

  return {
    async changes(cursor) {
      // scope=all: the adapter keeps completed tasks it owns, however old.
      const q = new URLSearchParams({ scope: "all" });
      if (cursor !== null) q.set("cursor", cursor);
      const a = await call("GET", `/sync/changes?${q.toString()}`);
      if (a.res.status === 410) {
        await a.res.body?.cancel().catch(() => undefined);
        return { reset: true };
      }
      return json<FeedPage>(a);
    },
    async mutate(batch: Mutation[]) {
      return (await json<{ results: MutationResult[] }>(await call("POST", "/sync/mutations", { client_id: clientId, mutations: batch }, mutationsTimeoutMs))).results;
    },
    async task(sid) {
      const a = await call("GET", `/tasks/${encodeURIComponent(sid)}`);
      if (a.res.status === 404) {
        await a.res.body?.cancel().catch(() => undefined);
        return null;
      }
      return (await json<{ data: FeedTask }>(a)).data;
    },
    async info() {
      const b = await json<{ sub_resources: boolean; backfill_remaining: number; backfill_failing?: unknown }>(await call("GET", "/adapter/self"));
      // A missing count reads as work left, so a malformed answer never opens a list.
      const remaining = typeof b.backfill_remaining === "number" && Number.isFinite(b.backfill_remaining) ? b.backfill_remaining : 1;
      const failing = typeof b.backfill_failing === "number" && Number.isFinite(b.backfill_failing) && b.backfill_failing > 0 ? b.backfill_failing : 0;
      return { sub_resources: b.sub_resources === true, backfill_remaining: remaining, backfill_failing: failing };
    },
    async reportSelf(s) {
      const a = await call("PUT", "/adapter/self", s);
      if (!a.res.ok) return fail(a);
      await a.res.body?.cancel().catch(() => undefined);
    },
  };
}
