import { describe, expect, it } from "vitest";
import { createFakeAdapter } from "./fake-adapter.ts";

describe("fake adapter", () => {
  const make = () => createFakeAdapter(() => [{ sid: "l1", name: "Inbox" }]);

  it("serves a form with a public key, the lists and no token value", () => {
    const a = make();
    const r = a.handle("GET", "adapters/sample/settings", undefined)!;
    const body = r.body as { public_key: string; list_choices: unknown[]; values: { token: unknown } };
    expect(body.public_key).toMatch(/^[A-Za-z0-9_-]{87}$/);
    expect(body.list_choices).toEqual([{ sid: "l1", name: "Inbox" }]);
    expect(body.values.token).toEqual({ set: false, expires: null });
  });

  it("refuses a save at an old rev, and marks the token set on a sealed save", () => {
    const a = make();
    const values = { poll_minutes: 5, writes: "off" };
    expect(a.handle("PUT", "adapters/sample/settings", { rev: 99, values })!.status).toBe(409);
    expect(a.handle("PUT", "adapters/sample/settings", { rev: 1, values, sealed_secrets: { token: {} } })!.status).toBe(200);
    const body = a.handle("GET", "adapters/sample/settings", undefined)!.body as { values: { token: { set: boolean } }; rev: number };
    expect(body.values.token.set).toBe(true);
    expect(body.rev).toBe(2);
  });

  it("answers a remove preview, then removes only on the exact name", () => {
    const a = make();
    expect(a.handle("POST", "adapters/sample/actions/remove", undefined)!.body).toMatchObject({ preview: { tasks: 3, lists: 1 } });
    expect(a.handle("POST", "adapters/sample/actions/remove", { confirm: "sample tracker" })!.status).toBe(422);
    expect(a.handle("POST", "adapters/sample/actions/remove", { confirm: "Sample Tracker" })!.status).toBe(200);
  });

  it("ignores paths that aren't adapter routes", () => {
    expect(make().handle("GET", "sync/info", undefined)).toBeNull();
  });
});
