// Cloudflare Access through the Node host's full handler (origin rewrite, body
// caps, OAuth front) and its socket upgrade check. Twin: test/access-flow.test.ts.
import { describe, it, expect, afterEach, vi } from "vitest";
import { openDatabase } from "../src/hosts/node/sqlite-db";
import { buildNodeEnv, prepareNodeEnv } from "../src/hosts/node/env";
import { loadIdentity, loadTokens, storeIdentity } from "@potem/core/auth/microsoft";
import { createHandler } from "../src/hosts/node/http";
import { ORIGIN, REDIRECT_URI, oauthClient, stubMicrosoft } from "./_oauth-client";
import { runAccessHalfConfiguredChecks, runAccessOffChecks, runAccessOnChecks } from "../test/_access-flow-checks";
import { ACCESS_VARS, AUD } from "../test/_access-keys";

afterEach(() => vi.unstubAllGlobals());

function host(vars: Record<string, string>) {
  const { env } = buildNodeEnv(openDatabase(":memory:"), {
    OWNER_EMAIL: "test-owner@example.com",
    MS_TENANT_ID: "test-tenant",
    MS_CLIENT_ID: "test-client",
    MS_CLIENT_SECRET: "test-secret",
    ...vars,
  });
  const handler = createHandler(env, { publicOrigin: ORIGIN });
  const socket = async (headers: Headers) => (await handler.authorizeSocket(headers)) !== null;
  return { env, handler, socket };
}

describe("Cloudflare Access (node host)", () => {
  it("gates /api/v1 and the socket, runs /app/signin and hands the token over at redemption", async () => {
    const h = host({ ...ACCESS_VARS, ACCESS_HANDOFF_REDIRECT_URIS: REDIRECT_URI });
    await runAccessOnChecks(h.env, h.handler.fetch, h.socket, (name, value) => {
      h.env[name] = value;
    });
    await h.handler.drain();
  });
  it("changes nothing when not configured", async () => {
    const h = host({});
    await runAccessOffChecks(h.handler.fetch, h.socket);
    await h.handler.drain();
  });
  it("serves the Apple association file when configured", async () => {
    const h = host({ APPLE_TEAM_ID: "ABCDE12345", APPLE_BUNDLE_IDS: "com.example.todo" });
    const res = await h.handler.fetch(new Request(`${ORIGIN}/.well-known/apple-app-site-association`));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ webcredentials: { apps: ["ABCDE12345.com.example.todo"] } });
  });
  it("fails closed when half configured", async () => {
    const h = host({ ACCESS_AUD: AUD });
    await runAccessHalfConfiguredChecks(h.handler.fetch, h.socket);
    await h.handler.drain();
  });
});

// In standalone mode the index is the only copy of the owner's tasks, so the
// identity-change wipe a Graph-mode sign-in runs would lose them for good.
describe("identity change on sign-in (node host)", () => {
  const VARS = {
    OWNER_EMAIL: "test-owner@example.com",
    MS_TENANT_ID: "test-tenant",
    MS_CLIENT_ID: "test-client",
    MS_CLIENT_SECRET: "test-secret",
  };
  const [L, T] = ["1", "2"].map((n) => n.padStart(32, "0"));
  const meAs = (id: string) => (url: string) =>
    url === "https://graph.microsoft.com/v1.0/me"
      ? Response.json({ id, displayName: "Owner", mail: VARS.OWNER_EMAIL, userPrincipalName: VARS.OWNER_EMAIL })
      : undefined;
  const previousOwner = {
    id: "me-old", displayName: "Owner", mail: VARS.OWNER_EMAIL, userPrincipalName: VARS.OWNER_EMAIL,
    first_seen: 1, last_seen: 1,
  };

  it("standalone mode refuses a different Microsoft identity and wipes nothing", async () => {
    const { env, core } = await prepareNodeEnv(openDatabase(":memory:"), { ...VARS, SYNC_SOURCE: "standalone" });
    await core.applyStandalone({ op: "list.create", sid: L, name: "Errands" });
    await core.applyStandalone({ op: "task.create", sid: T, list: L, fields: { title: "Buy stamps" }, order: new Date().toISOString(), now_ms: Date.now() });
    await storeIdentity(env, previousOwner);
    const epoch = (await core.authState()).epoch;
    stubMicrosoft(VARS.OWNER_EMAIL, meAs("me-new"));
    const handler = createHandler(env, { publicOrigin: ORIGIN });

    const { callback } = await oauthClient(handler.fetch).authorizeThroughCallback();
    expect(callback.status).toBe(403);
    expect(await callback.text()).toContain("owner_mismatch");
    expect(core.syncTask(T)?.data).toMatchObject({ title: "Buy stamps" });
    const feed = core.syncChanges({ limit: 500 });
    expect(feed.ok && feed.page.changes.some((c) => c.kind === "task" && c.id === T && !c.deleted)).toBe(true);
    expect(await loadTokens(env)).toBeNull();
    expect((await loadIdentity(env))?.id).toBe("me-old");
    expect((await core.authState()).epoch).toBe(epoch);
    await handler.drain();
  });

  // The identity is kept for the owner_mismatch check; a refresh token nobody
  // uses would only be a credential at rest.
  it("standalone mode stores the identity on sign-in but no Microsoft tokens", async () => {
    const { env } = await prepareNodeEnv(openDatabase(":memory:"), { ...VARS, SYNC_SOURCE: "standalone" });
    stubMicrosoft(VARS.OWNER_EMAIL, meAs("me-first"));
    const handler = createHandler(env, { publicOrigin: ORIGIN });

    const { callback } = await oauthClient(handler.fetch).authorizeThroughCallback();
    expect(callback.status).toBe(302);
    expect((await loadIdentity(env))?.id).toBe("me-first");
    expect(await loadTokens(env)).toBeNull();
    await handler.drain();
  });

  it("graph mode still wipes the cache for a different Microsoft identity", async () => {
    const { env, core } = await prepareNodeEnv(openDatabase(":memory:"), VARS);
    await storeIdentity(env, previousOwner);
    const epoch = (await core.authState()).epoch;
    stubMicrosoft(VARS.OWNER_EMAIL, meAs("me-new"));
    const handler = createHandler(env, { publicOrigin: ORIGIN });

    const { callback } = await oauthClient(handler.fetch).authorizeThroughCallback();
    expect(callback.status).toBe(302);
    expect((await loadIdentity(env))?.id).toBe("me-new");
    expect(await loadTokens(env)).not.toBeNull();
    expect((await core.authState()).epoch).not.toBe(epoch);
    await handler.drain();
  });
});
