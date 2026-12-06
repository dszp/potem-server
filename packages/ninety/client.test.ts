import { describe, expect, it } from "vitest";
import { createNinetyClient, NinetyError, type Fetch } from "./client";

const TOKEN = "tok-SECRET-123";
const ID = (n: number) => `aaaaaaaaaaaaaaaaaaaaaaa${n}`;

interface Call { method: string; url: string; path: string; headers: Record<string, string>; body: any }
type Reply = Response | ((c: Call) => Response | Promise<Response>);

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });

function stub(replies: Reply[] | ((c: Call) => Reply)) {
  const calls: Call[] = [];
  let i = 0;
  const f: Fetch = async (url, init) => {
    const u = new URL(url);
    const c: Call = {
      method: init?.method ?? "GET",
      url,
      path: u.pathname.replace(/^\/v1/, ""),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(c);
    const r = typeof replies === "function" ? replies(c) : replies[Math.min(i++, replies.length - 1)];
    if (typeof r === "function") return r(c);
    // A fresh Response each time: cancelling a clone's body waits on its tee sibling.
    return new Response(await r.clone().text(), { status: r.status, headers: r.headers });
  };
  return { f, calls };
}

const todo = (n: number, extra: object = {}) => ({
  id: ID(n), title: `Task ${n}`, isPersonal: true, completed: false, archived: false,
  userId: ID(90), companyId: ID(91), createdDate: "2026-01-01T00:00:00.000Z", updatedDate: "2026-01-02T00:00:00.000Z", ...extra,
});

const mk = (replies: Reply[] | ((c: Call) => Reply), extra: object = {}) => {
  const s = stub(replies);
  const sleeps: number[] = [];
  const client = createNinetyClient({ token: TOKEN, fetch: s.f, sleep: async (ms) => { sleeps.push(ms); }, ...extra });
  return { ...s, sleeps, client };
};

async function caught(p: Promise<unknown>): Promise<NinetyError> {
  try { await p; } catch (e) { return e as NinetyError; }
  throw new Error("expected a rejection");
}

describe("NinetyClient", () => {
  it("sends the bearer token", async () => {
    const { client, calls } = mk([json([{ _id: ID(1), name: "Example Team" }])]);
    await client.teams();
    expect(calls[0].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0].url).toBe("https://api.public.ninety.io/v1/teams");
  });

  it("queryTodos walks pages from 1 with pageSize 100 and a stable sort until totalCount", async () => {
    const page = (from: number, n: number) => Array.from({ length: n }, (_, k) => todo(from + k));
    const { client, calls } = mk([
      json({ items: page(1, 100), totalCount: 150 }),
      json({ items: page(101, 50), totalCount: 150 }),
    ]);
    const out = await client.queryTodos({ teamId: ID(5) });
    expect(out).toHaveLength(150);
    expect(calls.map((c) => c.body.page)).toEqual([1, 2]);
    for (const c of calls) {
      expect(c.path, "path").toBe("/todos/query/paged");
      expect(c.body, "body").toMatchObject({ pageSize: 100, sort: "dueDate", order: "asc", teamId: ID(5) });
    }
  });

  it("queryTodos passes the due-date window through", async () => {
    const { client, calls } = mk([json({ items: [], totalCount: 0 })]);
    expect(await client.queryTodos({ dueDateFrom: "2026-01-01", dueDateTo: "2026-02-01" })).toEqual([]);
    expect(calls[0].body).toMatchObject({ dueDateFrom: "2026-01-01", dueDateTo: "2026-02-01" });
  });

  it("queryTodos sends isPersonal when asked, for the caller's personal to-dos", async () => {
    const { client, calls } = mk([json({ items: [todo(1)], totalCount: 1 })]);
    expect(await client.queryTodos({ isPersonal: true })).toHaveLength(1);
    expect(calls[0].body).toMatchObject({ isPersonal: true });
  });

  it("pages that repeat ids on two walks in a row are bad_response, never a short list", async () => {
    const page = (from: number, n: number) => Array.from({ length: n }, (_, k) => todo(from + k));
    // The second page repeats 50 of the first: 150 rows, 100 to-dos. Both walks see it.
    const short = [json({ items: page(1, 100), totalCount: 150 }), json({ items: page(51, 50), totalCount: 150 })];
    const { client, calls } = mk([...short, ...short]);
    expect((await caught(client.queryTodos({}))).code).toBe("bad_response");
    expect(calls.map((c) => c.body.page), "one retry of the whole walk").toEqual([1, 2, 1, 2]);
  });

  it("a walk that comes up short is retried once from the first page", async () => {
    const page = (from: number, n: number) => Array.from({ length: n }, (_, k) => todo(from + k));
    const { client, calls } = mk([
      json({ items: page(1, 100), totalCount: 150 }),
      json({ items: page(51, 50), totalCount: 150 }), // short: repeats 50
      json({ items: page(1, 100), totalCount: 150 }),
      json({ items: page(101, 50), totalCount: 150 }),
    ]);
    const out = await client.queryTodos({});
    expect(out).toHaveLength(150);
    expect(new Set(out.map((t) => t.id)).size).toBe(150);
    expect(calls.map((c) => c.body.page)).toEqual([1, 2, 1, 2]);
  });

  it("a short page before totalCount is bad_response", async () => {
    const { client } = mk([json({ items: [todo(1)], totalCount: 150 })]);
    expect((await caught(client.queryTodos({}))).code).toBe("bad_response");
  });

  it("a non-array items is bad_response, not empty", async () => {
    const { client } = mk([json({ items: "nope", totalCount: 0 })]);
    expect((await caught(client.queryTodos({}))).code).toBe("bad_response");
  });

  it("a non-numeric totalCount is bad_response", async () => {
    const { client } = mk([json({ items: [], totalCount: "0" })]);
    expect((await caught(client.queryTodos({}))).code).toBe("bad_response");
  });

  it("queryTodos sends isPersonal true as its own query", async () => {
    const { client, calls } = mk([json({ items: [todo(1)], totalCount: 1 })]);
    await client.queryTodos({ isPersonal: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].body.isPersonal).toBe(true);
  });

  it("retries a 429 once after 1000 ms", async () => {
    const { client, sleeps, calls } = mk([json({}, 429), json([{ _id: ID(1), name: "Example Team" }])]);
    expect(await client.teams()).toHaveLength(1);
    expect(sleeps).toEqual([1000]);
    expect(calls).toHaveLength(2);
  });

  it("a second 429 is rate_limited", async () => {
    const { client, calls } = mk([json({}, 429)]);
    const e = await caught(client.teams());
    expect(e.code).toBe("rate_limited");
    expect(calls).toHaveLength(2);
  });

  it("getTodo returns null on 404", async () => {
    const { client } = mk([json({}, 404)]);
    expect(await client.getTodo(ID(1))).toBeNull();
  });

  it("companyTodos maps 403 to forbidden", async () => {
    const { client } = mk([json({}, 403)]);
    const e = await caught(client.companyTodos({ deleted: true }));
    expect(e.code).toBe("forbidden");
    expect(e.status).toBe(403);
  });

  it("companyTodos follows nextToken until none", async () => {
    const row = (n: number) => ({ id: ID(n), companyId: ID(91), userId: ID(90), title: `T${n}` });
    const { client, calls } = mk([
      json({ data: [row(1)], pagination: { nextToken: "cursor-2" } }),
      json({ data: [row(2)], pagination: { nextToken: null } }),
    ]);
    const out = await client.companyTodos({ deleted: true });
    expect(out.map((t) => t.id)).toEqual([ID(1), ID(2)]);
    expect(new URL(calls[0].url).searchParams.get("nextToken")).toBeNull();
    expect(new URL(calls[0].url).searchParams.get("deleted")).toBe("true");
    expect(new URL(calls[1].url).searchParams.get("nextToken")).toBe("cursor-2");
  });

  it("companyTodos with a missing pagination is bad_response", async () => {
    const { client } = mk([json({ data: [] })]);
    expect((await caught(client.companyTodos({ deleted: false }))).code).toBe("bad_response");
  });

  it("queryRocks pages from index 0 and joins userIds", async () => {
    const rock = (n: number) => ({ _id: ID(n), userId: ID(90), teamId: ID(5), companyId: ID(91), title: `R${n}`, archived: false, deleted: false, completed: false, dueDate: "2026-03-31T00:00:00.000Z", statusCode: "ON_TRACK" });
    const { client, calls } = mk([json({ items: Array.from({ length: 100 }, (_, k) => rock(k + 1)), totalCount: 101 }), json({ items: [rock(101)], totalCount: 101 })]);
    const out = await client.queryRocks({ userIds: [ID(90), ID(92)] });
    expect(out).toHaveLength(101);
    expect(calls.map((c) => c.body.pageIndex)).toEqual([0, 1]);
    expect(calls[0].body.userIds).toBe(`${ID(90)},${ID(92)}`);
  });

  it("rockMilestones maps ownedByUserId to userId and _id to id", async () => {
    const { client, calls } = mk([json([{ _id: ID(7), rockId: ID(3), companyId: ID(91), teamId: ID(5), ownedByUserId: ID(90), title: "M", dueDate: "2026-02-01T00:00:00.000Z", isDone: false, isDeleted: false }])]);
    const [m] = await client.rockMilestones(ID(3));
    expect(calls[0].path).toBe(`/rocks/${ID(3)}/milestones`);
    expect(m).toMatchObject({ id: ID(7), userId: ID(90) });
    expect(m).not.toHaveProperty("_id");
    expect(m).not.toHaveProperty("ownedByUserId");
  });

  it("queryRocks sends archived and every future scope", async () => {
    const { client, calls } = mk([json({ items: [], totalCount: 0 })]);
    await client.queryRocks({ userIds: [ID(90)], archived: true });
    expect(calls[0].body).toMatchObject({ archived: true, futureScope: "all", userIds: ID(90) });
  });

  it("rockMilestones takes an array or the single object the spec documents", async () => {
    const m = (n: number) => ({ _id: ID(n), rockId: ID(3), companyId: ID(91), teamId: ID(5), ownedByUserId: ID(90), title: `M${n}`, dueDate: "2026-02-01T00:00:00.000Z", isDone: false, isDeleted: false });
    // The spec types GET /rocks/{id}/milestones as one MilestoneResponseDTO while
    // describing it as "all Milestones"; both shapes are read.
    expect((await mk([json(m(7))]).client.rockMilestones(ID(3))).map((x) => x.id)).toEqual([ID(7)]);
    expect((await mk([json([m(7), m(8)])]).client.rockMilestones(ID(3))).map((x) => x.id)).toEqual([ID(7), ID(8)]);
    expect((await caught(mk([json("nope")]).client.rockMilestones(ID(3)))).code).toBe("bad_response");
  });

  it("rockMilestones reads {}, null and [] as no milestones", async () => {
    for (const body of [{}, null, []]) expect(await mk([json(body)]).client.rockMilestones(ID(3))).toEqual([]);
    // An object with fields but no id is still malformed.
    expect((await caught(mk([json({ title: "M" })]).client.rockMilestones(ID(3)))).code).toBe("bad_response");
  });

  it("companyMilestones walks the cursor by id with limit 100 and maps the owner", async () => {
    const row = (n: number) => ({ id: ID(n), companyId: ID(91), rockId: ID(3), teamId: ID(5), userId: ID(90), title: `M${n}`, isDone: false, dueDate: "2026-02-01T00:00:00.000Z", rockTitle: "R" });
    const { client, calls } = mk([
      json({ data: [row(1)], pagination: { nextToken: "cursor-2" } }),
      json({ data: [row(2)], pagination: { nextToken: null } }),
    ]);
    const out = await client.companyMilestones({ deleted: true });
    expect(out.map((m) => [m.id, m.userId, m.isDeleted])).toEqual([[ID(1), ID(90), false], [ID(2), ID(90), false]]);
    const q = new URL(calls[0].url).searchParams;
    expect([calls[0].path, q.get("limit"), q.get("deleted"), q.get("sortBy"), q.get("sortOrder"), q.get("nextToken")]).toEqual(["/milestones/company", "100", "true", "id", "asc", null]);
    expect(new URL(calls[1].url).searchParams.get("nextToken")).toBe("cursor-2");
    expect((await caught(mk([json({}, 403)]).client.companyMilestones({ deleted: false }))).code).toBe("forbidden");
  });

  it("getRock and getMilestone read by id and return null on 404", async () => {
    const rock = { _id: ID(3), userId: ID(90), teamId: ID(5), companyId: ID(91), title: "R", archived: false, deleted: false, completed: false, dueDate: "2026-03-31T00:00:00.000Z", statusCode: "ON_TRACK" };
    const ms = { _id: ID(7), rockId: ID(3), companyId: ID(91), teamId: ID(5), ownedByUserId: ID(90), title: "M", dueDate: "2026-02-01T00:00:00.000Z", isDone: false, isDeleted: false };
    const a = mk([json(rock)]);
    expect(await a.client.getRock(ID(3))).toMatchObject({ id: ID(3), userId: ID(90) });
    expect(a.calls[0]).toMatchObject({ method: "GET", path: `/rocks/${ID(3)}` });
    const b = mk([json(ms)]);
    expect(await b.client.getMilestone(ID(7))).toMatchObject({ id: ID(7), userId: ID(90) });
    expect(b.calls[0]).toMatchObject({ method: "GET", path: `/milestones/${ID(7)}` });
    expect(await mk([json({}, 404)]).client.getRock(ID(3))).toBeNull();
    expect(await mk([json({}, 404)]).client.getMilestone(ID(7))).toBeNull();
    expect((await caught(mk([]).client.getRock("bad"))).code).toBe("bad_request");
  });

  it("maps 401 to unauthorized and never retries it", async () => {
    const { client, calls, sleeps } = mk([json({}, 401)]);
    expect((await caught(client.teams())).code).toBe("unauthorized");
    expect(calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("never puts the token in an error message", async () => {
    const leaky: Fetch = async () => { throw new Error(`connect failed with Authorization: Bearer ${TOKEN}`); };
    const cases: Array<[string, string, () => Promise<unknown>]> = [
      ["400", "bad_request", () => mk([json({ echo: TOKEN }, 400)]).client.teams()],
      ["401", "unauthorized", () => mk([json({ echo: TOKEN }, 401)]).client.teams()],
      ["403", "forbidden", () => mk([json({ echo: TOKEN }, 403)]).client.companyTodos({ deleted: false })],
      ["404", "not_found", () => mk([json({ echo: TOKEN }, 404)]).client.teams()],
      ["429", "rate_limited", () => mk([json({ echo: TOKEN }, 429)]).client.teams()],
      ["500", "server", () => mk([json({ echo: TOKEN }, 500)]).client.teams()],
      ["bad_response", "bad_response", () => mk([json({ echo: TOKEN })]).client.teams()],
      ["network", "network", () => createNinetyClient({ token: TOKEN, fetch: leaky, sleep: async () => {} }).teams()],
      ["write_refused", "write_refused", () => mk([json({})]).client.updateTodo(ID(1), { completed: true })],
      ["bad id", "bad_request", () => mk([json({})]).client.getTodo(`x${TOKEN}`)],
    ];
    for (const [label, code, run] of cases) {
      const e = await caught(run());
      expect(e, label).toBeInstanceOf(NinetyError);
      expect(e.code, `${label} code`).toBe(code);
      expect(e.message, `${label} message`).not.toContain(TOKEN);
      expect(String(e.stack), `${label} stack`).not.toContain(TOKEN);
    }
    const bad = await caught(Promise.resolve().then(() => createNinetyClient({ token: TOKEN, fetch: leaky, baseUrl: `https://evil.example.com/${TOKEN}` })));
    expect(bad.message, "baseUrl message").not.toContain(TOKEN);
  });

  it("refuses a baseUrl outside the Ninety origin, allowing loopback", async () => {
    const f: Fetch = async () => json([]);
    for (const url of ["https://evil.example.com/v1", "http://api.public.ninety.io/v1", "https://api.public.ninety.io.evil.example.com/v1", "https://api.public.ninety.io@evil.example.com/v1", "not a url", "ftp://localhost/v1"]) {
      expect(() => createNinetyClient({ token: TOKEN, fetch: f, baseUrl: url }), url).toThrow(NinetyError);
    }
    for (const url of ["http://127.0.0.1:8787/v1", "http://localhost:8787/v1", "https://localhost/v1", "http://[::1]:8787/v1", "https://api.public.ninety.io/v1"]) {
      expect(() => createNinetyClient({ token: TOKEN, fetch: f, baseUrl: url }), url).not.toThrow();
    }
  });

  it("every request URL stays on the pinned origin (an id cannot redirect it)", async () => {
    const { client, calls } = mk([json([])]);
    // `//host` in a path would change the origin if concatenated carelessly.
    expect((await caught(client.usersByEmail("a@example.com").then(() => client.getTodo("@evil.example.com")))).code).toBe("bad_request");
    expect(calls.every((c) => new URL(c.url).origin === "https://api.public.ninety.io")).toBe(true);
  });

  it("users() asks for inactive users and usersByEmail does not", async () => {
    const { client, calls } = mk([json([{ id: ID(1), teamIds: [] }])]);
    await client.users();
    await client.usersByEmail("pat@example.com");
    expect(new URL(calls[0].url).searchParams.get("includeInactive"), "users").toBe("true");
    expect(new URL(calls[1].url).searchParams.has("includeInactive"), "usersByEmail").toBe(false);
    expect(new URL(calls[1].url).searchParams.get("email")).toBe("pat@example.com");
  });

  it("ids that are not 24 hex characters are bad_request before fetch", async () => {
    const { client, calls } = mk([json({})], { allowWrites: true });
    for (const [label, run] of [
      ["getTodo", () => client.getTodo("../teams")],
      ["rockMilestones", () => client.rockMilestones("abc")],
      ["updateTodo", () => client.updateTodo("ZZZZZZZZZZZZZZZZZZZZZZZZ", {})],
    ] as const) {
      expect((await caught(run())).code, label).toBe("bad_request");
    }
    expect(calls).toHaveLength(0);
  });

  it("a milestone with no owner id is bad_response", async () => {
    const { client } = mk([json([{ _id: ID(7), rockId: ID(3), title: "M" }])]);
    expect((await caught(client.rockMilestones(ID(3)))).code).toBe("bad_response");
  });

  it("companyTodos stops on a repeated nextToken", async () => {
    const { client } = mk([json({ data: [], pagination: { nextToken: "same" } })]);
    expect((await caught(client.companyTodos({ deleted: false }))).code).toBe("bad_response");
  });

  it("maps 500 to server and a thrown fetch to network", async () => {
    expect((await caught(mk([json({}, 500)]).client.teams())).code).toBe("server");
    const client = createNinetyClient({ token: TOKEN, fetch: async () => { throw new TypeError("x"); } });
    expect((await caught(client.teams())).code).toBe("network");
  });

  it("accepts _id or id and exposes id", async () => {
    const { client } = mk([json({ items: [{ ...todo(1), id: undefined, _id: ID(1) }, todo(2)], totalCount: 2 })]);
    const out = await client.queryTodos({});
    expect(out.map((t) => t.id)).toEqual([ID(1), ID(2)]);
    expect(out[0]).not.toHaveProperty("_id");
  });

  it("an entity with no id is bad_response", async () => {
    const { client } = mk([json([{ name: "Example Team" }])]);
    expect((await caught(client.teams())).code).toBe("bad_response");
  });

  it("updateTodo without allowWrites throws write_refused and fetch is never called", async () => {
    const { client, calls } = mk([json(todo(1))]);
    expect((await caught(client.updateTodo(ID(1), { completed: true }))).code).toBe("write_refused");
    expect(calls).toHaveLength(0);
  });

  it("updateTodo with allowWrites sends PATCH /todos/{id}", async () => {
    const { client, calls } = mk([json(todo(1, { completed: true }))], { allowWrites: true });
    const t = await client.updateTodo(ID(1), { completed: true });
    expect(t.completed).toBe(true);
    expect(calls[0]).toMatchObject({ method: "PATCH", path: `/todos/${ID(1)}`, body: { completed: true } });
  });

  it("a client without allowWrites sends only GET and the two query POSTs", async () => {
    const { client, calls } = mk((c) => {
      if (c.path === "/todos/query/paged" || c.path === "/rocks/query/paged") return json({ items: [], totalCount: 0 });
      if (c.path === "/todos/company" || c.path === "/milestones/company") return json({ data: [], pagination: { nextToken: null } });
      if (c.path === `/todos/${ID(1)}`) return json(todo(1));
      if (c.path === `/rocks/${ID(3)}` || c.path === `/milestones/${ID(7)}`) return json({}, 404);
      return json([]);
    });
    const methods: Array<[string, () => Promise<unknown>]> = [
      ["teams", () => client.teams()],
      ["usersByEmail", () => client.usersByEmail("pat@example.com")],
      ["users", () => client.users()],
      ["queryTodos", () => client.queryTodos({})],
      ["getTodo", () => client.getTodo(ID(1))],
      ["companyTodos", () => client.companyTodos({ deleted: false })],
      ["queryRocks", () => client.queryRocks({})],
      ["getRock", () => client.getRock(ID(3))],
      ["rockMilestones", () => client.rockMilestones(ID(3))],
      ["getMilestone", () => client.getMilestone(ID(7))],
      ["companyMilestones", () => client.companyMilestones({ deleted: false })],
      ["updateTodo", () => client.updateTodo(ID(1), { title: "x" }).catch(() => undefined)],
    ];
    for (const [name, run] of methods) await run().catch((e) => { if (name !== "updateTodo") throw e; });
    // Every method on the interface is in the walk.
    expect(methods.map(([n]) => n).sort()).toEqual(Object.keys(client).sort());
    const seen = new Set(calls.map((c) => `${c.method} ${c.path.replace(ID(1), "{id}").replace(ID(3), "{id}").replace(ID(7), "{id}")}`));
    expect([...seen].sort()).toEqual([
      "GET /milestones/company",
      "GET /milestones/{id}",
      "GET /rocks/{id}",
      "GET /rocks/{id}/milestones",
      "GET /teams",
      "GET /todos/company",
      "GET /todos/{id}",
      "GET /users",
      "POST /rocks/query/paged",
      "POST /todos/query/paged",
    ]);
  });
});

describe("request deadline", () => {
  it("a fetch that never answers is cut off and reported as network", async () => {
    let seen: AbortSignal | null | undefined;
    const c = createNinetyClient({
      token: TOKEN,
      timeoutMs: 20,
      fetch: (_url, init) => {
        seen = init?.signal;
        return new Promise<Response>(() => {});
      },
    });
    await expect(c.teams()).rejects.toMatchObject({ name: "NinetyError", code: "network" });
    expect(seen?.aborted).toBe(true);
  });

  it("a body that never ends is cut off and reported as network", async () => {
    const c = createNinetyClient({ token: TOKEN, timeoutMs: 20, fetch: async () => new Response(new ReadableStream({ start() {} }), { status: 200 }) });
    await expect(c.teams()).rejects.toMatchObject({ name: "NinetyError", code: "network" });
  });
});

describe("an outside abort signal", () => {
  it("aborts a request in flight and starts no later one", async () => {
    const ac = new AbortController();
    let fetches = 0;
    const c = createNinetyClient({
      token: TOKEN,
      signal: ac.signal,
      fetch: () => {
        fetches++;
        return new Promise<Response>(() => {});
      },
    });
    const first = c.teams();
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    await expect(first).rejects.toMatchObject({ name: "NinetyError", code: "network" });
    await expect(c.teams()).rejects.toMatchObject({ code: "network" });
    expect(fetches).toBe(1);
  });
});

describe("beforeRequest", () => {
  it("runs before every fetch, the 429 retry included, and a throw from it stops the request", async () => {
    let calls = 0;
    let fetched = 0;
    const c = createNinetyClient({
      token: "tok",
      baseUrl: "https://api.public.ninety.io/v1",
      sleep: async () => undefined,
      beforeRequest: () => {
        if (++calls > 2) throw new Error("budget");
      },
      fetch: async () => {
        fetched++;
        return fetched === 1 ? json({}, 429) : json({ items: [] });
      },
    });
    await c.teams().catch(() => undefined);
    expect(calls).toBe(2);
    expect(fetched).toBe(2);
    await expect(c.teams()).rejects.toThrow("budget");
    expect(fetched).toBe(2);
  });
});

describe("redirects", () => {
  it("never follows one with the bearer token: every request asks for redirect: manual", async () => {
    const inits: RequestInit[] = [];
    const c = createNinetyClient({
      token: TOKEN,
      sleep: async () => undefined,
      fetch: async (_url, init) => {
        inits.push(init ?? {});
        return json({ items: [], totalCount: 0 });
      },
    });
    await c.users().catch(() => undefined);
    await c.queryTodos({}).catch(() => undefined);
    expect(inits.length).toBeGreaterThan(0);
    // Not "error": Cloudflare Workers refuse it in fetch and in new Request.
    for (const init of inits) expect(init.redirect).toBe("manual");
  });

  it("refuses a redirect answer without requesting its location", async () => {
    const urls: string[] = [];
    const c = createNinetyClient({
      token: TOKEN,
      sleep: async () => undefined,
      fetch: async (url) => {
        urls.push(url);
        return new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com/" } });
      },
    });
    const e = await c.usersByEmail("owner@example.com").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(NinetyError);
    expect((e as NinetyError).code).toBe("bad_response");
    expect(urls).toHaveLength(1);
    expect(urls[0].startsWith("https://api.public.ninety.io/")).toBe(true);
  });
});
