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
});
