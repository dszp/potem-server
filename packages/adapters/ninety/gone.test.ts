import { describe, expect, it } from "vitest";
import { NinetyError, type NinetyClient } from "@potem/ninety/client";
import type { NinetyMilestone, NinetyRock, NinetyTodo, NinetyTodoSummary } from "@potem/ninety/types";
import { confirmDeletions, resolveGone, resolveRecordsGone } from "./gone";
import { createMemoryStore } from "./memory-store";

const ME = "aaaaaaaaaaaaaaaaaaaaaaa9";
const SOMEONE = "aaaaaaaaaaaaaaaaaaaaaaa8";
const id = (n: number) => `cccccccccccccccccccc${n.toString(16).padStart(4, "0")}`;

function client(o: { company?: NinetyTodoSummary[] | NinetyError; get?: Record<string, NinetyTodo | null | NinetyError> }) {
  const calls: string[] = [];
  const c = {
    companyTodos: async ({ deleted }: { deleted: boolean }) => {
      calls.push(`company deleted=${deleted}`);
      if (o.company instanceof NinetyError) throw o.company;
      return o.company ?? [];
    },
    getTodo: async (t: string) => {
      calls.push(`get ${t}`);
      const v = o.get?.[t];
      if (v instanceof NinetyError) throw v;
      if (v === undefined) throw new Error(`unexpected getTodo ${t}`);
      return v;
    },
  } as unknown as NinetyClient;
  return { c, calls };
}
const mine = (n: number, userId = ME) => ({ id: id(n), userId }) as NinetyTodo;
const store = () => createMemoryStore({ sealKey: "test-seal-key-0123456789abcdef-0123456789" }).store;
const forbidden = new NinetyError("forbidden", "x", 403);

describe("resolveGone", () => {
  it("admin path marks deleted from the company list", async () => {
    const s = store();
    const { c, calls } = client({ company: [{ id: id(1), userId: ME, companyId: "x", title: "t", deleted: true }], get: { [id(2)]: mine(2) } });
    const r = await resolveGone([id(1), id(2)], { ninety: c, selfUserId: ME, store: s });
    expect([...r]).toEqual([[id(1), "deleted"], [id(2), "present"]]);
    expect(calls).toEqual(["company deleted=true", `get ${id(2)}`]);
    expect(await s.getMeta("role")).toBe("admin");
  });

  it("403 falls back to getTodo and records role member", async () => {
    const s = store();
    const { c, calls } = client({ company: forbidden, get: { [id(1)]: null } });
    expect([...(await resolveGone([id(1)], { ninety: c, selfUserId: ME, store: s }))]).toEqual([[id(1), "unknown"]]);
    expect(calls).toEqual(["company deleted=true", `get ${id(1)}`]);
    expect(await s.getMeta("role")).toBe("member");
  });

  it("role is re-probed on the next tick", async () => {
    const s = store();
    await resolveGone([id(1)], { ninety: client({ company: forbidden, get: { [id(1)]: mine(1) } }).c, selfUserId: ME, store: s });
    expect(await s.getMeta("role")).toBe("member");
    const next = client({ company: [{ id: id(1), userId: ME, companyId: "x", title: "t", deleted: true }] });
    expect([...(await resolveGone([id(1)], { ninety: next.c, selfUserId: ME, store: s }))]).toEqual([[id(1), "deleted"]]);
    expect(next.calls).toEqual(["company deleted=true"]);
    expect(await s.getMeta("role")).toBe("admin");
  });

  it("404 means deleted, on two ticks in a row", async () => {
    const s = store();
    const { c } = client({ company: forbidden, get: { [id(1)]: null, [id(2)]: null } });
    const tick = (ids: number[]) => resolveGone(ids.map(id), { ninety: c, selfUserId: ME, store: s });
    expect([...(await tick([1, 2])).values()]).toEqual(["unknown", "unknown"]);
    // To-do 2 is back in the results on the next tick: its first 404 is forgotten.
    expect([...(await tick([1])).values()]).toEqual(["deleted"]);
    expect([...(await tick([2])).values()]).toEqual(["unknown"]);
    expect([...(await tick([2])).values()]).toEqual(["deleted"]);
    // A tick with nothing gone forgets every 404 too.
    await tick([]);
    expect([...(await tick([1])).values()]).toEqual(["unknown"]);
  });

  it("a company row counts only when it is marked deleted and is the caller's", async () => {
    const row = (n: number, extra: Partial<NinetyTodoSummary>) => ({ id: id(n), userId: ME, companyId: "x", title: "t", ...extra }) as NinetyTodoSummary;
    // deleted=true also lists live to-dos; `deleted` may be absent on them.
    const { c, calls } = client({
      company: [row(1, {}), row(2, { deleted: false }), row(3, { deleted: true, userId: SOMEONE })],
      get: { [id(1)]: mine(1), [id(2)]: mine(2), [id(3)]: mine(3) },
    });
    const r = await resolveGone([1, 2, 3].map(id), { ninety: c, selfUserId: ME, store: store() });
    expect([...r.values()]).toEqual(["present", "present", "present"]);
    expect(calls.slice(1)).toEqual([1, 2, 3].map((n) => `get ${id(n)}`));
  });

  it("another userId means reassigned", async () => {
    const { c } = client({ company: forbidden, get: { [id(1)]: mine(1, SOMEONE) } });
    expect((await resolveGone([id(1)], { ninety: c, selfUserId: ME, store: store() })).get(id(1))).toBe("reassigned");
  });

  it("present keeps the task", async () => {
    const { c } = client({ company: forbidden, get: { [id(1)]: { ...mine(1), archived: true } } });
    expect((await resolveGone([id(1)], { ninety: c, selfUserId: ME, store: store() })).get(id(1))).toBe("present");
  });

  it("keeps the task when the existence check fails", async () => {
    const get = {
      [id(1)]: new NinetyError("server", "x", 503),
      [id(2)]: new NinetyError("network", "x"),
      [id(3)]: new NinetyError("rate_limited", "x", 429),
      [id(4)]: new NinetyError("bad_response", "x", 200),
      [id(5)]: new NinetyError("forbidden", "x", 403),
    };
    // A company call that fails for another reason falls back without changing the role.
    const s = store();
    await s.putMeta("role", "admin");
    const { c } = client({ company: new NinetyError("server", "x", 500), get });
    const r = await resolveGone([1, 2, 3, 4, 5].map(id), { ninety: c, selfUserId: ME, store: s });
    expect([...r.values()]).toEqual(["unknown", "unknown", "unknown", "unknown", "unknown"]);
    expect(await s.getMeta("role")).toBe("admin");
  });

  it("a 401 stops the pass", async () => {
    const { c } = client({ company: forbidden, get: { [id(1)]: new NinetyError("unauthorized", "x", 401) } });
    await expect(resolveGone([id(1)], { ninety: c, selfUserId: ME, store: store() })).rejects.toMatchObject({ code: "unauthorized" });
  });
});

describe("resolveRecordsGone", () => {
  it("reads rocks and milestones by id: deleted flag, owner, two 404s, failures kept", async () => {
    const s = store();
    const calls: string[] = [];
    const rocks: Record<string, NinetyRock | null | NinetyError> = {
      [id(1)]: { id: id(1), userId: ME, deleted: true } as NinetyRock,
      [id(2)]: { id: id(2), userId: SOMEONE, deleted: false } as NinetyRock,
      [id(3)]: { id: id(3), userId: ME, deleted: false, archived: true } as NinetyRock,
      [id(4)]: null,
      [id(5)]: new NinetyError("server", "x", 503),
    };
    const milestones: Record<string, NinetyMilestone | null> = { [id(6)]: { id: id(6), userId: ME, isDeleted: true } as NinetyMilestone, [id(7)]: null };
    const c = {
      getRock: async (r: string) => {
        calls.push(`rock ${r}`);
        const v = rocks[r];
        if (v instanceof NinetyError) throw v;
        return v;
      },
      getMilestone: async (m: string) => {
        calls.push(`milestone ${m}`);
        return milestones[m];
      },
    } as unknown as NinetyClient;
    const ids = [...[1, 2, 3, 4, 5].map((n) => `rock-${id(n)}`), `milestone-${id(6)}`, `milestone-${id(7)}`];
    const first = await resolveRecordsGone(ids, { ninety: c, selfUserId: ME, store: s });
    expect([...first.values()]).toEqual(["deleted", "reassigned", "present", "unknown", "unknown", "deleted", "unknown"]);
    expect(calls).toEqual([...[1, 2, 3, 4, 5].map((n) => `rock ${id(n)}`), `milestone ${id(6)}`, `milestone ${id(7)}`]);
    const second = await resolveRecordsGone([`rock-${id(4)}`, `milestone-${id(7)}`], { ninety: c, selfUserId: ME, store: s });
    expect([...second.values()]).toEqual(["deleted", "deleted"]);
  });
});

describe("confirmDeletions", () => {
  it("needs a held pass and its exact count", async () => {
    const s = store();
    expect(await confirmDeletions(s, 3)).toEqual({ error: "invalid_state", status: 409 });
    await s.putMeta("deletions:held", JSON.stringify({ ids: ["a", "b", "c"], count: 3 }));
    expect(await confirmDeletions(s, 4)).toEqual({ error: "confirmation_mismatch", status: 422, pending_deletions: 3 });
    expect(await s.getMeta("deletions:confirmed")).toBeNull();
    expect(await confirmDeletions(s, 3)).toEqual({ ok: true });
    expect(JSON.parse((await s.getMeta("deletions:confirmed"))!)).toEqual({ ids: ["a", "b", "c"], count: 3 });
  });
});
