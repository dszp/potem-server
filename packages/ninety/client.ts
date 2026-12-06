import { NinetyError, errorForStatus } from "./errors";
import type {
  GetTodosQuery,
  NinetyMilestone,
  NinetyRock,
  NinetyTeam,
  NinetyTodo,
  NinetyTodoSummary,
  NinetyUser,
  UpdateTodo,
} from "./types";

export { NinetyError } from "./errors";
export type { NinetyErrorCode } from "./errors";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface NinetyClientOptions {
  token: string;
  fetch: Fetch;
  baseUrl?: string;
  sleep?: (ms: number) => Promise<void>;
  allowWrites?: boolean;
  // Each request's deadline, fetch and body together (the 429 retry
  // included). A request that runs past it is aborted and reported as
  // network, like an unreachable server.
  timeoutMs?: number;
  // Called before every request, the 429 retry included; a throw from it
  // ends the request before fetch is reached (a host's call budget).
  beforeRequest?: () => void;
  // An outside abort: every request in flight is cut off when it fires, and
  // none starts after (reported as network, like a deadline).
  signal?: AbortSignal;
}

export interface NinetyClient {
  teams(): Promise<NinetyTeam[]>;
  usersByEmail(email: string): Promise<NinetyUser[]>;
  users(): Promise<NinetyUser[]>;
  queryTodos(q: Omit<GetTodosQuery, "page" | "pageSize" | "sort">): Promise<NinetyTodo[]>;
  getTodo(id: string): Promise<NinetyTodo | null>;
  companyTodos(o: { deleted: boolean }): Promise<NinetyTodoSummary[]>;
  // Active rocks, or archived ones with archived: true; every future scope.
  queryRocks(q: { userIds?: string[]; archived?: boolean }): Promise<NinetyRock[]>;
  getRock(id: string): Promise<NinetyRock | null>;
  rockMilestones(rockId: string): Promise<NinetyMilestone[]>;
  getMilestone(id: string): Promise<NinetyMilestone | null>;
  // Every milestone on a non-archived rock in the company; with deleted:
  // true, also deleted ones and those whose rock is deleted (no flag tells
  // them apart). Owners and admins only: others get forbidden.
  companyMilestones(o: { deleted: boolean }): Promise<NinetyMilestone[]>;
  updateTodo(id: string, patch: UpdateTodo): Promise<NinetyTodo>;
}

const DEFAULT_BASE_URL = "https://api.public.ninety.io/v1";
const TODO_PAGE_SIZE = 100; // the API maximum
const ROCK_PAGE_SIZE = 100; // the API allows 200
const COMPANY_PAGE_LIMIT = 100;
const MAX_PAGES = 1000; // stops a server that never reaches totalCount
const RETRY_429_MS = 1000;
const TIMEOUT_MS = 8000;
const SHORT = Symbol("short walk");

// The only POSTs that read. Everything else that is not a GET is a write.
const READ_POSTS = new Set(["/todos/query/paged", "/rocks/query/paged"]);

type Json = Record<string, unknown>;

const badResponse = (path: string, why: string) =>
  new NinetyError("bad_response", `Ninety ${path} returned an unexpected shape: ${why}`, 200);

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}

// Every entity is normalized in one place below: `_id` or `id` becomes `id`.
function withId(o: unknown, path: string, kind: string): Json & { id: string } {
  if (!isObject(o)) throw badResponse(path, `${kind} is not an object`);
  const id = str(o._id) ?? str(o.id);
  if (!id) throw badResponse(path, `${kind} has no id`);
  const { _id: _drop, ...rest } = o;
  return { ...rest, id };
}

const toTeam = (o: unknown, p: string) => withId(o, p, "team") as unknown as NinetyTeam;
const toUser = (o: unknown, p: string): NinetyUser => {
  const u = withId(o, p, "user");
  return { ...u, teamIds: Array.isArray(u.teamIds) ? (u.teamIds as string[]) : [] } as unknown as NinetyUser;
};
const toTodo = (o: unknown, p: string) => withId(o, p, "to-do") as unknown as NinetyTodo;
const toSummary = (o: unknown, p: string) => withId(o, p, "to-do summary") as unknown as NinetyTodoSummary;
const toRock = (o: unknown, p: string): NinetyRock => {
  const r = withId(o, p, "rock");
  const milestones = Array.isArray(r.milestones) ? r.milestones.map((m) => toMilestone(m, p)) : undefined;
  return (milestones ? { ...r, milestones } : r) as unknown as NinetyRock;
};
// The API names the owner `ownedByUserId`; the adapter's type calls it `userId`.
const toMilestone = (o: unknown, p: string): NinetyMilestone => {
  const m = withId(o, p, "milestone");
  const { ownedByUserId, ...rest } = m;
  const userId = str(ownedByUserId) ?? str(m.userId);
  if (!userId) throw badResponse(p, "milestone has no owner id");
  return { ...rest, userId } as unknown as NinetyMilestone;
};

function list<T>(body: unknown, path: string, map: (o: unknown, p: string) => T): T[] {
  if (!Array.isArray(body)) throw badResponse(path, "expected an array");
  return body.map((o) => map(o, path));
}

const PINNED_ORIGIN = "https://api.public.ninety.io";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

// Host-pin: the Bearer token only ever goes to Ninety's API host, or to loopback for tests.
function pinnedOrigin(baseUrl: string): string {
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new NinetyError("bad_request", "Ninety baseUrl is not a URL");
  }
  const loopback = (u.protocol === "http:" || u.protocol === "https:") && LOOPBACK_HOSTS.has(u.hostname);
  if (u.origin !== PINNED_ORIGIN && !loopback) throw new NinetyError("bad_request", "Ninety baseUrl must be the Ninety API origin or loopback");
  return u.origin;
}

const ID_RE = /^[0-9a-f]{24}$/;
function checkId(id: string, what: string): string {
  if (!ID_RE.test(id)) throw new NinetyError("bad_request", `Ninety ${what} id is not a 24-character hex id`);
  return id;
}

export function createNinetyClient(o: NinetyClientOptions): NinetyClient {
  const base = (o.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const origin = pinnedOrigin(base);
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const allowWrites = o.allowWrites === true;
  const timeoutMs = o.timeoutMs ?? TIMEOUT_MS;

  async function send(method: string, path: string, signal: AbortSignal, query?: Record<string, string>, body?: unknown, retried = false): Promise<Response> {
    const isWrite = method !== "GET" && !(method === "POST" && READ_POSTS.has(path));
    // Refused before fetch is ever called.
    if (isWrite && !allowWrites) throw new NinetyError("write_refused", `Ninety ${method} ${path} refused: writes are off`);
    const qs = query && Object.keys(query).length ? `?${new URLSearchParams(query).toString()}` : "";
    const headers: Record<string, string> = { Authorization: `Bearer ${o.token}`, Accept: "application/json" };
    // A redirect would carry the Bearer token to wherever it points: never
    // followed. "manual" hands back the 3xx, refused below; "error" would say
    // the same, but Cloudflare Workers refuse it ("does not make sense at the
    // edge"), in fetch and in new Request.
    const init: RequestInit = { method, headers, signal, redirect: "manual" };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const url = `${base}${path}${qs}`;
    if (new URL(url).origin !== origin) throw new NinetyError("bad_request", `Ninety ${method} ${path} resolves outside the pinned origin`);
    o.beforeRequest?.();
    let res: Response;
    try {
      res = await o.fetch(url, init);
    } catch {
      // The underlying message is dropped: it could echo the request.
      throw new NinetyError("network", `Ninety ${method} ${path} could not be reached`);
    }
    // workerd and Node's fetch return the 3xx itself; a spec-strict fetch
    // returns an opaque redirect, whose status is 0.
    if (res.status === 0 || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => {});
      throw badResponse(path, `redirect (${res.status}) refused`);
    }
    if (res.status === 429 && !retried) {
      await res.body?.cancel().catch(() => {});
      await sleep(RETRY_429_MS);
      return send(method, path, signal, query, body, true);
    }
    return res;
  }

  async function call(method: string, path: string, opts: { query?: Record<string, string>; body?: unknown; notFoundNull?: boolean } = {}): Promise<unknown> {
    // Raced as well as passed to fetch: a fetch that ignores its signal, or
    // a body read the signal doesn't reach, still ends at the deadline.
    if (o.signal?.aborted) throw new NinetyError("network", `Ninety ${method} ${path} was cancelled`);
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = o.signal ? AbortSignal.any([deadline, o.signal]) : deadline;
    const late = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(new NinetyError("network", `Ninety ${method} ${path} took over ${timeoutMs} ms or was cancelled`)), { once: true }),
    );
    late.catch(() => undefined);
    const res = await Promise.race([send(method, path, signal, opts.query, opts.body), late]);
    if (res.status === 404 && opts.notFoundNull) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw errorForStatus(res.status, `Ninety ${method} ${path}`);
    }
    let text: string;
    try {
      text = await Promise.race([res.text(), late]);
    } catch (e) {
      if (e instanceof NinetyError) throw e;
      throw new NinetyError("network", `Ninety ${method} ${path} could not be read`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw badResponse(path, "body is not JSON");
    }
  }

  // POST …/query/paged readers share this shape: { items, totalCount }.
  // Rows are kept once per id. Pages that shift while they are read can
  // repeat a row and skip another; a result with fewer ids than totalCount
  // is refused rather than returned short, because a reader takes a missing
  // to-do as gone from Ninety. A short walk is retried once from the first
  // page, since a shift between two reads is the likely cause.
  // GET listings paged by an opaque cursor (pagination.nextToken).
  async function walkCursor<T>(path: string, filter: Record<string, string>, map: (o: unknown, p: string) => T): Promise<T[]> {
    const out: T[] = [];
    let token: string | undefined;
    const seen = new Set<string>();
    for (let n = 0; n < MAX_PAGES; n++) {
      const query: Record<string, string> = { limit: String(COMPANY_PAGE_LIMIT), ...filter };
      if (token !== undefined) query.nextToken = token;
      const body = await call("GET", path, { query });
      if (!isObject(body) || !Array.isArray(body.data)) throw badResponse(path, "data is not an array");
      if (!isObject(body.pagination) || !("nextToken" in body.pagination)) throw badResponse(path, "pagination.nextToken is missing");
      out.push(...body.data.map((i) => map(i, path)));
      const next = body.pagination.nextToken;
      if (next === null || next === undefined) return out;
      // The spec types the cursor as an opaque object; send a string as is, anything else as JSON.
      token = typeof next === "string" ? next : JSON.stringify(next);
      if (seen.has(token)) throw badResponse(path, "nextToken repeated");
      seen.add(token);
    }
    throw badResponse(path, "too many pages");
  }

  async function walkPaged<T extends { id: string }>(path: string, pageSize: number, firstPage: number, request: (page: number) => Json, map: (o: unknown, p: string) => T): Promise<T[]> {
    const first = await walkOnce(path, pageSize, firstPage, request, map);
    if (first !== SHORT) return first;
    const second = await walkOnce(path, pageSize, firstPage, request, map);
    if (second !== SHORT) return second;
    throw badResponse(path, "repeated rows before totalCount");
  }

  async function walkOnce<T extends { id: string }>(path: string, pageSize: number, firstPage: number, request: (page: number) => Json, map: (o: unknown, p: string) => T): Promise<T[] | typeof SHORT> {
    const out = new Map<string, T>();
    let rows = 0;
    for (let n = 0; n < MAX_PAGES; n++) {
      const body = await call("POST", path, { body: request(firstPage + n) });
      if (!isObject(body) || !Array.isArray(body.items)) throw badResponse(path, "items is not an array");
      if (typeof body.totalCount !== "number" || !Number.isFinite(body.totalCount)) throw badResponse(path, "totalCount is not a number");
      const items = body.items.map((i) => map(i, path));
      for (const i of items) if (!out.has(i.id)) out.set(i.id, i);
      rows += items.length;
      if (rows >= body.totalCount) {
        if (out.size < body.totalCount) return SHORT;
        return [...out.values()];
      }
      if (items.length < pageSize) throw badResponse(path, "short page before totalCount");
    }
    throw badResponse(path, "too many pages");
  }

  return {
    async teams() {
      return list(await call("GET", "/teams"), "/teams", toTeam);
    },
    async usersByEmail(email) {
      return list(await call("GET", "/users", { query: { email } }), "/users", toUser);
    },
    async users() {
      // Comment authors may be deactivated; without this they would drop out.
      return list(await call("GET", "/users", { query: { includeInactive: "true" } }), "/users", toUser);
    },
    queryTodos(q) {
      return walkPaged("/todos/query/paged", TODO_PAGE_SIZE, 1, (page) => ({ ...q, sort: "dueDate", order: "asc", page, pageSize: TODO_PAGE_SIZE }), toTodo);
    },
    async getTodo(id) {
      const path = `/todos/${checkId(id, "to-do")}`;
      const body = await call("GET", path, { notFoundNull: true });
      return body === null ? null : toTodo(body, "/todos/{id}");
    },
    companyTodos({ deleted }) {
      return walkCursor("/todos/company", { deleted: String(deleted) }, toSummary);
    },
    companyMilestones({ deleted }) {
      // Sorted by id so the cursor walks a stable order; the summary has no
      // isDeleted, so it reads as false.
      return walkCursor("/milestones/company", { deleted: String(deleted), sortBy: "id", sortOrder: "asc" }, (o, p) => {
        const m = toMilestone(o, p);
        return { ...m, isDeleted: m.isDeleted === true };
      });
    },
    queryRocks(q) {
      // Every future scope: the spec gives futureScope no default, and a rock
      // planned for a later quarter missing from the results would read as gone.
      const filter: Json = { futureScope: "all", ...(q.archived !== undefined ? { archived: q.archived } : {}) };
      if (q.userIds && q.userIds.length) filter.userIds = q.userIds.join(",");
      return walkPaged(
        "/rocks/query/paged",
        ROCK_PAGE_SIZE,
        0, // pageIndex is 0-based
        (pageIndex) => ({ ...filter, sortField: "dueDate", sortDirection: "ASC", pageSize: ROCK_PAGE_SIZE, pageIndex }),
        toRock,
      );
    },
    async getRock(id) {
      const body = await call("GET", `/rocks/${checkId(id, "rock")}`, { notFoundNull: true });
      return body === null ? null : toRock(body, "/rocks/{id}");
    },
    async rockMilestones(rockId) {
      const body = await call("GET", `/rocks/${checkId(rockId, "rock")}/milestones`);
      // The spec's schema is one MilestoneResponseDTO, its description "all
      // Milestones for a Rock": an array is read as such, a lone object as
      // one, and null or {} as none.
      if (body === null || (isObject(body) && Object.keys(body).length === 0)) return [];
      return list(isObject(body) ? [body] : body, "/rocks/{id}/milestones", toMilestone);
    },
    async getMilestone(id) {
      const body = await call("GET", `/milestones/${checkId(id, "milestone")}`, { notFoundNull: true });
      return body === null ? null : toMilestone(body, "/milestones/{id}");
    },
    async updateTodo(id, patch) {
      const body = await call("PATCH", `/todos/${checkId(id, "to-do")}`, { body: patch });
      return toTodo(body, "/todos/{id}");
    },
  };
}
