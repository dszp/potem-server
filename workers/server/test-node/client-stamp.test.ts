// test-node/client-stamp.test.ts
// Tokens carry which app install and sign-in they are for (Props.client), so
// the mutation log can name the app that sent a request.
import { describe, it, expect } from "vitest";
import { clientStamp } from "@potem/core/auth/client-stamp";
import { authorizationServerOptions } from "../src/hosts/shared/oauth";

describe("clientStamp", () => {
  it("labels the sign-in with a stable hash of the grant id, never the id", async () => {
    const a = await clientStamp("client-1", "grant-1", "Potem Web");
    expect(a).toEqual({ id: "client-1", name: "Potem Web", session: expect.stringMatching(/^[0-9a-f]{16}$/) });
    expect((await clientStamp("client-1", "grant-1", "Potem Web")).session).toBe(a.session);
    expect((await clientStamp("client-1", "grant-2", "Potem Web")).session).not.toBe(a.session);
    expect(JSON.stringify(a)).not.toContain("grant-1");
  });

  it("keeps a client_name only when it is short printable text", async () => {
    for (const bad of ["", "   ", "line\nbreak", "x".repeat(61), "tab\there", "naïve"]) {
      expect([bad, (await clientStamp("c", "g", bad)).name]).toEqual([bad, undefined]);
    }
    expect((await clientStamp("c", "g", null)).name).toBeUndefined();
    expect((await clientStamp("c", "g", "  Potem for iPhone ")).name).toBe("Potem for iPhone");
  });
});

describe("the token callback stamps the client", () => {
  const options = (names: Record<string, string>) =>
    authorizationServerOptions<Record<string, unknown>>({
      origin: "https://todo.example.com",
      toAppEnv: (e) => e as never,
      lookupClientName: async (_env, id) => names[id] ?? null,
    });
  const call = (opts: ReturnType<typeof options>, props: Record<string, unknown>) =>
    opts.tokenExchangeCallback!({
      grantType: "authorization_code", clientId: "client-1", subjectClientId: "client-1", userId: "owner",
      grantId: "grant-1", scope: [], requestedScope: [], resource: "https://todo.example.com/api/v1", props, env: {},
    } as never);

  it("adds the client to the grant at code redemption", async () => {
    const r = await call(options({ "client-1": "Potem Web" }), { user: "u", epoch: "e", authorized_at: 1 });
    expect(r).toMatchObject({ newProps: { user: "u", epoch: "e", authorized_at: 1, client: { id: "client-1", name: "Potem Web" } } });
  });

  it("still moves an Access handoff out of the grant", async () => {
    const r = await call(options({}), { user: "u", epoch: "e", authorized_at: 1, access_handoff: "h" });
    const props = (r as { newProps: Record<string, unknown> }).newProps;
    expect(props.client).toMatchObject({ id: "client-1" });
    expect(Object.keys(props).some((k) => k.includes("handoff"))).toBe(false);
  });

  // The refresh path runs the grant check first: an env whose index reports epoch "e".
  const refreshEnv = { ownerIndex: () => ({ authState: async () => ({ epoch: "e", reauth: false }) }) };
  const refresh = (lookup: (env: unknown, id: string) => Promise<string | null>, props: Record<string, unknown>) =>
    authorizationServerOptions<Record<string, unknown>>({ origin: "https://todo.example.com", toAppEnv: (e) => e as never, lookupClientName: lookup })
      .tokenExchangeCallback!({
        grantType: "refresh_token", clientId: "client-1", subjectClientId: "client-1", userId: "owner",
        grantId: "grant-1", scope: [], requestedScope: [], resource: "https://todo.example.com/api/v1", props, env: refreshEnv,
      } as never);
  const grant = () => ({ user: "u", epoch: "e", authorized_at: Date.now() });

  it("stamps a grant from before the stamp at its next refresh, then leaves it alone", async () => {
    const r = (await refresh(async () => "Potem Web", grant())) as { newProps: Record<string, unknown> };
    expect(r.newProps.client).toMatchObject({ id: "client-1", name: "Potem Web" });
    expect(await refresh(async () => "Potem Web", r.newProps)).toBeUndefined();
  });

  it("keeps the stamped name when the lookup fails", async () => {
    const stamped = ((await refresh(async () => "Potem Web", grant())) as { newProps: Record<string, unknown> }).newProps;
    expect(await refresh(async () => { throw new Error("kv down"); }, stamped)).toBeUndefined();
  });

  it("never stamps a revoked grant", async () => {
    await expect(refresh(async () => "Potem Web", { ...grant(), epoch: "old" })).rejects.toThrow();
  });
});
