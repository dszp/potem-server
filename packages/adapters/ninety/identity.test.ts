import { describe, expect, it } from "vitest";
import { NinetyError, type NinetyClient } from "@potem/ninety/client";
import type { NinetyTodo, NinetyUser, NinetyTeam } from "@potem/ninety/types";
import { acceptToken, checkTickIdentity, rememberIdentity, resolveIdentity, type Identity } from "./identity";
import { createMemoryStore } from "./memory-store";

const COMPANY = "aaaaaaaaaaaaaaaaaaaaaaa0";
const OTHER_CO = "aaaaaaaaaaaaaaaaaaaaaaa1";
const ME = "aaaaaaaaaaaaaaaaaaaaaaa9";
const TEAM = "bbbbbbbbbbbbbbbbbbbbbbb1";
const SOMEONE = "aaaaaaaaaaaaaaaaaaaaaaa8";
const user = (id: string, primaryEmail = "Owner@Example.com"): NinetyUser => ({ id, primaryEmail, teamIds: [] });
let next = 0;
const todo = (userId = ME, companyId = COMPANY) => ({ id: `c${String(next++).padStart(23, "0")}`, userId, companyId }) as NinetyTodo;

function client(o: { users?: NinetyUser[] | NinetyError; todos?: NinetyTodo[] | NinetyError; teams?: NinetyTeam[] | NinetyError } = {}): NinetyClient & { calls: string[] } {
  const calls: string[] = [];
  const answer = <T>(v: T | NinetyError) => (v instanceof NinetyError ? Promise.reject(v) : Promise.resolve(v));
  return {
    calls,
    usersByEmail: (email: string) => {
      calls.push(`usersByEmail ${email}`);
      return answer(o.users ?? [user(ME)]);
    },
    queryTodos: (q: object) => {
      calls.push(`queryTodos ${JSON.stringify(q)}`);
      return answer(o.todos ?? [todo()]);
    },
    teams: () => {
      calls.push("teams");
      return answer(o.teams ?? [{ id: TEAM, name: "Finance" }]);
    },
  } as unknown as NinetyClient & { calls: string[] };
}

const store = () => createMemoryStore({ sealKey: "test-seal-key-0123456789abcdef-0123456789" }).store;

describe("resolveIdentity", () => {
  it("resolves the user from ninety_email and checks the caller's to-dos", async () => {
    const c = client();
    expect(await resolveIdentity(c, "owner@example.com")).toEqual({ userId: ME, companyId: COMPANY });
    // Team and personal to-dos are two reads (readOwnTodos).
    expect(c.calls).toEqual(["usersByEmail owner@example.com", "queryTodos {}", "queryTodos {\"isPersonal\":true}"]);
    // The caller's to-dos already read this tick are used as they are.
    const d = client();
    expect(await resolveIdentity(d, "OWNER@example.COM", [todo()])).toEqual({ userId: ME, companyId: COMPANY });
    expect(d.calls).toEqual(["usersByEmail OWNER@example.COM"]);
    // No to-dos: the company is unknown, not wrong.
    expect(await resolveIdentity(client({ todos: [] }), "owner@example.com")).toEqual({ userId: ME, companyId: null });
  });

  it("is identity_unknown unless the email names exactly one user", async () => {
    expect(await resolveIdentity(client({ users: [] }), "owner@example.com")).toEqual({ error: "identity_unknown" });
    expect(await resolveIdentity(client({ users: [user(ME), user(SOMEONE)] }), "owner@example.com")).toEqual({ error: "identity_unknown" });
    expect(await resolveIdentity(client({ users: [user(ME, "someone@example.com")] }), "owner@example.com")).toEqual({ error: "identity_unknown" });
    // A user without an email can't be the one the owner named.
    expect(await resolveIdentity(client({ users: [{ id: ME, teamIds: [] }] }), "owner@example.com")).toEqual({ error: "identity_unknown" });
    expect(await resolveIdentity(client(), "")).toEqual({ error: "identity_unknown" });
  });

  it("is identity_mismatch when the caller's to-dos belong to someone else or two companies", async () => {
    expect(await resolveIdentity(client({ todos: [todo(), todo(SOMEONE)] }), "owner@example.com")).toEqual({ error: "identity_mismatch" });
    expect(await resolveIdentity(client({ todos: [todo(), todo(ME, OTHER_CO)] }), "owner@example.com")).toEqual({ error: "identity_mismatch" });
  });

  it("is token_refused on a 401 and identity_unavailable when Ninety can't answer", async () => {
    expect(await resolveIdentity(client({ users: new NinetyError("unauthorized", "x", 401) }), "owner@example.com")).toEqual({ error: "token_refused" });
    for (const code of ["server", "network", "rate_limited", "bad_response"] as const) {
      expect(await resolveIdentity(client({ users: new NinetyError(code, "x", 500) }), "owner@example.com")).toEqual({ error: "identity_unavailable" });
      expect(await resolveIdentity(client({ todos: new NinetyError(code, "x", 500) }), "owner@example.com")).toEqual({ error: "identity_unavailable" });
    }
  });
});

describe("acceptToken (settings PUT)", () => {
  // What the settings PUT does once the save succeeded.
  const accept = async (s: ReturnType<typeof store>) => {
    const r = await acceptToken(client(), s, "owner@example.com");
    if (!("identity" in r)) throw new Error("refused");
    await rememberIdentity(s, r.identity);
    return r.identity as Identity;
  };

  it("accepts the first token's identity and stores nothing itself", async () => {
    const s = store();
    expect(await acceptToken(client(), s, "owner@example.com")).toEqual({ identity: { userId: ME, companyId: COMPANY }, teams: [{ id: TEAM, name: "Finance" }] });
    expect(await s.getMeta("identity")).toBeNull();
    await rememberIdentity(s, { userId: ME, companyId: COMPANY });
    expect(JSON.parse((await s.getMeta("identity"))!)).toEqual({ userId: ME, companyId: COMPANY });
  });

  it("a token for another user is token_other_user", async () => {
    const s = store();
    await accept(s);
    const other = client({ users: [user(SOMEONE)], todos: [todo(SOMEONE)] });
    expect(await acceptToken(other, s, "owner@example.com")).toEqual({ error: "token_other_user" });
    // Another company for the same user id is refused the same way.
    expect(await acceptToken(client({ todos: [todo(ME, OTHER_CO)] }), s, "owner@example.com")).toEqual({ error: "token_other_user" });
    expect(JSON.parse((await s.getMeta("identity"))!)).toEqual({ userId: ME, companyId: COMPANY });
    // The same user again is accepted.
    expect(await acceptToken(client(), s, "owner@example.com")).toMatchObject({ identity: { userId: ME, companyId: COMPANY } });
  });

  it("a team read Ninety can't answer is identity_unavailable; a refused one is token_refused", async () => {
    const s = store();
    expect(await acceptToken(client({ teams: new NinetyError("server", "down", 503) }), s, "owner@example.com")).toEqual({ error: "identity_unavailable" });
    expect(await acceptToken(client({ teams: new NinetyError("unauthorized", "no", 401) }), s, "owner@example.com")).toEqual({ error: "token_refused" });
  });
});

describe("checkTickIdentity", () => {
  it("a different user than the stored one is identity_mismatch; unreachable changes nothing", async () => {
    const s = store();
    const r = await acceptToken(client(), s, "owner@example.com");
    if ("identity" in r) await rememberIdentity(s, r.identity);
    expect(await checkTickIdentity(client({ users: [user(SOMEONE)], todos: [todo(SOMEONE)] }), s, "owner@example.com", [todo(SOMEONE)])).toEqual({ error: "identity_mismatch" });
    expect(await checkTickIdentity(client({ users: new NinetyError("network", "x") }), s, "owner@example.com", [todo()])).toEqual({ error: "identity_unavailable" });
    expect(JSON.parse((await s.getMeta("identity"))!)).toEqual({ userId: ME, companyId: COMPANY });
    expect(await checkTickIdentity(client(), s, "owner@example.com", [todo()])).toEqual({ identity: { userId: ME, companyId: COMPANY } });
  });

  it("fills in a company learned later, and stores a first identity", async () => {
    const s = store();
    expect(await checkTickIdentity(client(), s, "owner@example.com", [])).toEqual({ identity: { userId: ME, companyId: null } });
    expect(await checkTickIdentity(client(), s, "owner@example.com", [todo()])).toEqual({ identity: { userId: ME, companyId: COMPANY } });
    expect(JSON.parse((await s.getMeta("identity"))!)).toEqual({ userId: ME, companyId: COMPANY });
  });
});
