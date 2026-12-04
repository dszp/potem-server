import { describe, expect, it } from "vitest";
import { createdSid, mutationId } from "./inbound";
import { adoptId, createId, uuidFrom } from "./ids";
import { CredentialRevoked, POTEM_MUTATIONS_TIMEOUT_MS, POTEM_TIMEOUT_MS, createPotemApi } from "./potem-api";

// The server's sid grammar (packages/core/sync/mutations.ts SID_RE) and its
// mutation id grammar (ID_RE), copied: this package may not import core values.
const SERVER_SID = /^[0-9a-f]{32}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SERVER_MUTATION_ID = /^[A-Za-z0-9._:-]{1,100}$/;

describe("ids", () => {
  it("derives a create sid as a version 8 UUID from SHA-256 of the snapshot id", () => {
    const a = createdSid("todo-cccccccccccccccccccc0001");
    expect(a).toMatch(SERVER_SID);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(createdSid("todo-cccccccccccccccccccc0001")).toBe(a);
    expect(createdSid("todo-cccccccccccccccccccc0002")).not.toBe(a);
    // SHA-256("ninety|todo-cccccccccccccccccccc0001"), first 16 bytes, version and variant set.
    expect(a.replace(/-/g, "")).toHaveLength(32);
  });

  it("builds mutation ids the server accepts", () => {
    const snap = "milestone-cccccccccccccccccccc0001";
    for (const id of [mutationId(snap, 1), mutationId(snap, 123456), `ninety-create-${snap}`]) expect(id).toMatch(SERVER_MUTATION_ID);
    expect(mutationId("todo-cccccccccccccccccccc0001", 3)).toBe("ninety-todo-cccccccccccccccccccc0001-3");
  });

  it("an install id salts every id; no install id keeps the ids an existing install already used", () => {
    const snap = "milestone-cccccccccccccccccccc0001";
    const salt = "a1b2c3d4e5f6";
    expect(createdSid(snap, salt)).toMatch(SERVER_SID);
    expect(createdSid(snap, salt)).not.toBe(createdSid(snap));
    expect(createdSid(snap, salt)).toBe(createdSid(snap, salt));
    expect(createdSid(snap, "")).toBe(createdSid(snap));
    expect(mutationId(snap, 3, salt)).not.toBe(mutationId(snap, 3));
    for (const id of [mutationId(snap, 1, salt), mutationId(`${snap}-step`, 123456, salt), createId(snap, "-step-r12", salt), adoptId(snap, "-r12", salt)]) {
      expect(id).toMatch(SERVER_MUTATION_ID);
    }
    expect(createId(snap, "", "")).toBe(`ninety-create-${snap}`);
    expect(adoptId(snap, "-r2", "")).toBe(`ninety-adopt-${snap}-r2`);
    expect(createId(snap, "", salt)).not.toBe(createId(snap, ""));
    expect(adoptId(snap, "", salt)).not.toBe(adoptId(snap, ""));
    expect(uuidFrom(`${snap}|link|1`, salt)).not.toBe(uuidFrom(`${snap}|link|1`));
  });
});

describe("createPotemApi info", () => {
  const info = (b: unknown) => createPotemApi({ credential: "pad_x", send: async () => Response.json(b) }).info();
  it("reads backfill_failing, and takes a missing or malformed count as none", async () => {
    expect(await info({ sub_resources: true, backfill_remaining: 0, backfill_failing: 3 })).toEqual({ sub_resources: true, backfill_remaining: 0, backfill_failing: 3 });
    expect((await info({ sub_resources: true, backfill_remaining: 0 })).backfill_failing).toBe(0);
    expect((await info({ sub_resources: true, backfill_remaining: 0, backfill_failing: "x" })).backfill_failing).toBe(0);
  });
});

describe("createPotemApi", () => {
  const api = (status: number, body: unknown = {}) =>
    createPotemApi({ credential: "pad_x", send: async () => new Response(JSON.stringify(body), { status }) });

  it("turns a 401 into CredentialRevoked on every call", async () => {
    const a = api(401, { error: "unauthorized" });
    await expect(a.changes(null)).rejects.toBeInstanceOf(CredentialRevoked);
    await expect(a.mutate([])).rejects.toBeInstanceOf(CredentialRevoked);
    await expect(a.info()).rejects.toBeInstanceOf(CredentialRevoked);
  });

  it("reads a 2xx that isn't JSON as bad_json", async () => {
    const a = createPotemApi({ credential: "pad_x", send: async () => new Response("<html>", { status: 200 }) });
    await expect(a.info()).rejects.toMatchObject({ name: "PotemError", status: 200, code: "bad_json" });
    await expect(a.changes(null)).rejects.toMatchObject({ code: "bad_json" });
  });

  it("reads a 410 from the feed as a reset", async () => {
    expect(await api(410, { error: "cursor_reset" }).changes("k.1")).toEqual({ reset: true });
  });

  it("reads a malformed backfill count as work left", async () => {
    expect(await api(200, { sub_resources: true }).info()).toEqual({ sub_resources: true, backfill_remaining: 1, backfill_failing: 0 });
  });

  it("sends the credential and asks for every task", async () => {
    let seen: Request | null = null;
    const a = createPotemApi({
      credential: "pad_secret",
      send: async (req) => {
        seen = req;
        return Response.json({ cursor: "c", has_more: false, changes: [], backfill: { remaining: 0 } });
      },
    });
    await a.changes("k.2");
    const req = seen as unknown as Request;
    expect(req.headers.get("authorization")).toBe("Bearer pad_secret");
    expect(new URL(req.url).pathname).toBe("/api/v1/sync/changes");
    expect(Object.fromEntries(new URL(req.url).searchParams)).toEqual({ scope: "all", cursor: "k.2" });
  });
});

describe("createPotemApi deadline", () => {
  it("a call that never answers is cut off as a 503 the pass already handles", async () => {
    let seen: Request | null = null;
    const a = createPotemApi({
      credential: "pad_x",
      timeoutMs: 20,
      send: (req) => {
        seen = req;
        return new Promise<Response>(() => {});
      },
    });
    await expect(a.info()).rejects.toMatchObject({ name: "PotemError", status: 503, code: "timeout" });
    expect((seen as unknown as Request).signal.aborted).toBe(true);
  });

  it("a body that never ends is cut off too", async () => {
    const a = createPotemApi({ credential: "pad_x", timeoutMs: 20, send: async () => new Response(new ReadableStream({ start() {} }), { status: 200 }) });
    await expect(a.changes(null)).rejects.toMatchObject({ name: "PotemError", status: 503, code: "timeout" });
  });
});

describe("createPotemApi mutations deadline", () => {
  it("POST /sync/mutations gets the longer limit; every other call the short one", async () => {
    // Every answer takes 60 ms: past the short limit, within the mutations one.
    const slow = (body: unknown) => () => new Promise<Response>((r) => setTimeout(() => r(Response.json(body)), 60));
    const a = createPotemApi({ credential: "pad_x", timeoutMs: 20, mutationsTimeoutMs: 500, send: slow({ results: [] }) });
    expect(await a.mutate([])).toEqual([]);
    const b = createPotemApi({ credential: "pad_x", timeoutMs: 20, mutationsTimeoutMs: 500, send: slow({ sub_resources: true, backfill_remaining: 0 }) });
    await expect(b.info()).rejects.toMatchObject({ status: 503, code: "timeout" });
  });

  it("defaults to 30 s for mutations and 8 s for the rest", () => {
    expect(POTEM_TIMEOUT_MS).toBe(8000);
    expect(POTEM_MUTATIONS_TIMEOUT_MS).toBe(30_000);
  });
});
