// The adapter's relay surface and tick (handler.ts) against the real Node
// handler, with a stub Ninety. Nothing here reaches Ninety.
import { afterEach, describe, expect, it, vi } from "vitest";
import { NinetyError } from "@potem/ninety/client";
import type { NinetyTodo } from "@potem/ninety/types";
import { fromBase64Url } from "../base64url";
import { sealSecret } from "../seal";
import { createNinetyAdapter, type NinetyAdapter } from "./handler";
import { IDENTITY_META } from "./identity";
import { localState, saveSettings, syncPass } from "./lifecycle";
import { ninetyWorld } from "./lifecycle-harness.test-support";
import { LIST_A, LIST_B, NOW, ORIGIN, TEAM_A, TEAM_B, createdFor, setup, todo, todoId } from "./node-harness.test-support";
import { TEAMS_META } from "./teams";
import { StaleSettings, type AdapterDeps } from "./ports";
import { createPotemApi, PotemError } from "./potem-api";

afterEach(() => {
  vi.restoreAllMocks();
});

const MIN = 60_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const snapId = (n: number) => `todo-${todoId(n)}`;

type Answer = { status: number; body: any };

function request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, signal?: AbortSignal): Request {
  return new Request(`https://adapter.internal${path}`, {
    method,
    headers: { "content-type": "application/json", "x-potem-request-id": crypto.randomUUID(), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
  });
}

async function call(a: NinetyAdapter, method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Answer> {
  return read(await a.relay(request(method, path, body, headers)));
}

async function read(res: Response): Promise<Answer> {
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}

// The form as the apps would read it, and a token sealed to its key.
async function sealed(a: NinetyAdapter, token: string, rev?: number) {
  const g = await call(a, "GET", "/settings");
  const pub = fromBase64Url(g.body.public_key as string);
  if (!pub) throw new Error("no public key");
  return { form: g.body, token: await sealSecret(pub, "ninety", "token", rev ?? (g.body.rev as number), token) };
}

async function world(todos: NinetyTodo[] = [todo(1)]) {
  const h = await setup();
  const n = ninetyWorld(h, todos);
  return { h, n };
}

async function active(todos: NinetyTodo[] = [todo(1)]) {
  const { h, n } = await world(todos);
  await n.enabled("active");
  expect((await syncPass(n.deps())).inbound?.created).toBe(todos.length);
  return { h, n };
}

// Deps whose Potem API uses whichever credential the adapter holds.
const withCredentials = (h: Awaited<ReturnType<typeof setup>>, d: AdapterDeps): AdapterDeps => ({
  ...d,
  potem: (credential: string) => createPotemApi({ origin: ORIGIN, credential, send: (req: Request) => h.handler.adapterApi(req) }),
});

// A pass held inside its first feed read until the test lets it go.
async function heldPass() {
  const { h, n } = await active();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered!: () => void;
  const inPass = new Promise<void>((r) => (entered = r));
  const changes = h.potem.changes;
  h.potem.changes = async (c) => {
    entered();
    await gate;
    return changes(c);
  };
  const go = () => {
    h.potem.changes = changes;
    release();
  };
  return { h, n, inPass, go };
}


describe("GET /settings", () => {
  it("GET settings never returns the token", async () => {
    const { h, n } = await world();
    await n.enabled("active");
    await h.store.putSecret("token", "tok-0123456789-not-for-the-server");
    const a = createNinetyAdapter(n.deps());
    const r = await call(a, "GET", "/settings");
    expect(r.status).toBe(200);
    expect(Object.keys(r.body).sort()).toEqual(["public_key", "rev", "schema", "status", "values"]);
    expect(r.body.values.token).toEqual({ set: true, expires: null });
    expect(r.body.rev).toBe(1);
    expect(r.body.schema.fields.map((f: { id: string }) => f.id)).toContain("teams");
    // P-256 uncompressed, 65 bytes, base64url.
    expect(fromBase64Url(r.body.public_key)?.length).toBe(65);
    const text = JSON.stringify(r.body);
    expect(text).not.toContain("tok-0123456789-not-for-the-server");
    expect(text).not.toContain(h.token);
    const jwk = JSON.parse((await h.store.getSecret("private_key"))!) as { d: string };
    expect(text).not.toContain(jwk.d);
    // The same key on the next read.
    expect((await call(a, "GET", "/settings")).body.public_key).toBe(r.body.public_key);
    await h.handler.drain();
  });

  it("shows an unset token, list refs as stored and no list names", async () => {
    const { h, n } = await world();
    const a = createNinetyAdapter(n.deps());
    const r = await call(a, "GET", "/settings");
    expect(r.body.values.token).toEqual({ set: false, expires: null });
    expect(r.body.values.teams).toEqual({
      bbbbbbbbbbbbbbbbbbbbbbb1: { todos: LIST_A, rocks: null, milestones: "off" },
      bbbbbbbbbbbbbbbbbbbbbbb2: { todos: LIST_B, rocks: null, milestones: "off" },
    });
    expect(JSON.stringify(r.body)).not.toContain("Team A");
    expect(r.body.status).toMatchObject({ state: "off", writes: "off", last_pass: null });
    await h.handler.drain();
  });
});

describe("teams by name", () => {
  const teamsField = (body: any) => body.schema.fields.find((f: { id: string }) => f.id === "teams");
  const TEAM_C = "bbbbbbbbbbbbbbbbbbbbbbb3";

  it("before any token, mapped teams show by id with a help line saying to save the token", async () => {
    const { h, n } = await world();
    const f = teamsField((await call(createNinetyAdapter(n.deps()), "GET", "/settings")).body);
    expect(f.repeat).toBe(true);
    expect(f.rows).toEqual([
      { key: TEAM_A, label: TEAM_A },
      { key: TEAM_B, label: TEAM_B },
    ]);
    expect(f.help).toBe("Save Ninety token to show Teams");
    await h.handler.drain();
  });

  it("with nothing mapped and no token, rows is empty", async () => {
    const { h, n } = await world();
    const { settings, rev } = await h.store.getSettings();
    await saveSettings(h.store, { ...settings, teams: {} }, rev);
    const f = teamsField((await call(createNinetyAdapter(n.deps()), "GET", "/settings")).body);
    expect(f.rows).toEqual([]);
    await h.handler.drain();
  });

  it("a token save reads the teams; the form then lists them by name, and a mapped team it can't see last", async () => {
    const { h, n } = await world();
    n.over.teams = async () => [
      { id: TEAM_C, name: "Sales" },
      { id: TEAM_A, name: "Finance" },
    ];
    const a = createNinetyAdapter(n.deps());
    const { form, token } = await sealed(a, "tok-new");
    expect((await call(a, "PUT", "/settings", { rev: form.rev, values: form.values, sealed_secrets: { token } })).status).toBe(200);
    const f = teamsField((await call(a, "GET", "/settings")).body);
    expect(f.rows).toEqual([
      { key: TEAM_A, label: "Finance" },
      { key: TEAM_C, label: "Sales" },
      { key: TEAM_B, label: `${TEAM_B} (not found in Ninety)` },
    ]);
    expect(f.help).toBeUndefined();
    await h.handler.drain();
  });

  it("a token save whose team read fails saves nothing and says Ninety didn't answer", async () => {
    const { h, n } = await world();
    n.over.teams = async () => {
      throw new NinetyError("server", "down", 503);
    };
    const a = createNinetyAdapter(n.deps());
    const { form, token } = await sealed(a, "tok-new");
    const r = await call(a, "PUT", "/settings", { rev: form.rev, values: form.values, sealed_secrets: { token } });
    expect(r.status).toBe(422);
    expect(r.body.errors.map((e: { field: string }) => e.field)).toEqual(["token"]);
    expect(await h.store.getSecret("token")).toBeNull();
    expect(await h.store.getMeta(TEAMS_META)).toBeNull();
    await h.handler.drain();
  });

  it("a pass reads the teams when it has none or they are an hour old, and not sooner", async () => {
    const { h, n } = await world();
    await n.enabled("active");
    let reads = 0;
    n.over.teams = async () => {
      reads++;
      return [{ id: TEAM_A, name: `Finance ${reads}` }];
    };
    await syncPass(n.deps(at(0)));
    expect(reads).toBe(1);
    await syncPass(n.deps(at(40 * MIN)));
    expect(reads).toBe(1);
    await syncPass(n.deps(at(61 * MIN)));
    expect(reads).toBe(2);
    expect(JSON.parse((await h.store.getMeta(TEAMS_META))!).teams).toEqual([{ id: TEAM_A, name: "Finance 2" }]);
    await h.handler.drain();
  });

  it("a pass whose team read fails keeps the old list and syncs anyway", async () => {
    const { h, n } = await world();
    await n.enabled("active");
    n.over.teams = async () => [{ id: TEAM_A, name: "Finance" }];
    await syncPass(n.deps(at(0)));
    n.over.teams = async () => {
      throw new NinetyError("network", "down");
    };
    const r = await syncPass(n.deps(at(80 * MIN)));
    expect(r.state).toBe("active");
    expect(JSON.parse((await h.store.getMeta(TEAMS_META))!).teams).toEqual([{ id: TEAM_A, name: "Finance" }]);
    await h.handler.drain();
  });
});

describe("a list the adapter made, in the form", () => {
  it("GET answers a made { new } list as its sid, and an unmade one as { new }", async () => {
    const { h, n } = await world();
    const { settings, rev } = await h.store.getSettings();
    await saveSettings(h.store, { ...settings, personal: { todos: { new: "Ninety-Personal" } }, unmapped_teams: { new: "Not made yet" } }, rev);
    await h.store.putMeta("new_list:Ninety-Personal", JSON.stringify({ sid: LIST_A, made: true }));
    await h.store.putMeta("new_list:Not made yet", JSON.stringify({ sid: LIST_B, made: false }));
    const v = (await call(createNinetyAdapter(n.deps()), "GET", "/settings")).body.values;
    expect(v.personal.todos).toBe(LIST_A);
    expect(v.unmapped_teams).toEqual({ new: "Not made yet" });
    await h.handler.drain();
  });
});

describe("a stored secret that can't be opened", () => {
  it("GET settings answers 200 with the token unset and secrets_unreadable", async () => {
    const { h, n } = await world();
    await n.enabled("active");
    await h.store.putSecret("token", "tok-0123456789-not-for-the-server");
    await call(createNinetyAdapter(n.deps()), "GET", "/settings"); // makes the sealing key
    for (const which of ["token", "private_key"] as const) {
      h.corrupt(which);
      const r = await call(createNinetyAdapter(n.deps()), "GET", "/settings");
      expect(r.status, which).toBe(200);
      expect(r.body.values.token, which).toEqual({ set: false, expires: null });
      expect(r.body.status.secrets_unreadable, which).toBe(true);
      await h.store.deleteSecret(which);
    }
    // Readable again: no flag.
    const ok = await call(createNinetyAdapter(n.deps()), "GET", "/settings");
    expect(ok.body.status.secrets_unreadable).toBe(false);
    await h.handler.drain();
  });

  it("the tick stops in error without throwing, and removing refuses rather than wipe", async () => {
    const { h, n } = await active();
    h.corrupt("token");
    const a = createNinetyAdapter(n.deps());
    await expect(a.tick(at(60 * MIN))).resolves.toBeUndefined();
    expect(await localState(h.store)).toBe("error");
    await a.tick(at(120 * MIN));
    expect(await localState(h.store)).toBe("error");
    // The credential unreadable too: that is not "never enabled". Removing
    // wipes nothing and claims nothing; the owner is told why.
    h.corrupt("credential");
    for (const body of [{}, { confirm: "Ninety.io" }]) {
      const r = await call(a, "POST", "/actions/remove", body);
      expect(r, JSON.stringify(body)).toEqual({ status: 422, body: { error: "secrets_unreadable" } });
    }
    expect(await localState(h.store)).toBe("error");
    expect(await h.store.snapshots()).not.toEqual([]);
    expect(h.task(createdFor(1))).not.toBeNull();
    await h.handler.drain();
  });

  it("a removal already running when the credential becomes unreadable stops without wiping", async () => {
    const { h, n } = await active();
    const a = createNinetyAdapter(n.deps());
    expect((await call(a, "POST", "/actions/remove", { confirm: "Ninety.io" })).body.state).toBe("removing");
    h.corrupt("credential");
    await a.tick(at(60 * MIN));
    expect(await localState(h.store)).toBe("error");
    expect(await h.store.snapshots()).not.toEqual([]);
    await h.handler.drain();
  });

  it("enable and test_token answer token_missing for an unreadable token", async () => {
    const { h, n } = await world();
    await n.enabled("off");
    await h.store.putSecret("token", "tok-0123456789-not-for-the-server");
    h.corrupt("token");
    const a = createNinetyAdapter(n.deps());
    expect((await call(a, "POST", "/actions/test_token", {})).body).toEqual({ error: "token_missing" });
    await h.handler.drain();
  });
});

describe("the sealing key", () => {
  it("a removal's wipe takes the key with it: the next read makes a new one", async () => {
    const { h, n } = await world();
    const a = createNinetyAdapter(n.deps());
    const first = (await call(a, "GET", "/settings")).body.public_key;
    await h.store.wipe();
    const next = (await call(a, "GET", "/settings")).body.public_key;
    expect(next).not.toBe(first);
    const jwk = JSON.parse((await h.store.getSecret("private_key"))!) as { x: string };
    expect(fromBase64Url(next)!.slice(1, 33)).toEqual(fromBase64Url(jwk.x));
    await h.handler.drain();
  });

  it("no key is made while removing: public_key is null", async () => {
    const { h, n } = await world();
    await h.store.putMeta("state", "removing");
    const a = createNinetyAdapter(n.deps());
    const r = await call(a, "GET", "/settings");
    expect(r.status).toBe(200);
    expect(r.body.public_key).toBeNull();
    expect(await h.store.getSecret("private_key")).toBeNull();
    await h.handler.drain();
  });

  it("two first reads at once make one key", async () => {
    const { h, n } = await world();
    const a = createNinetyAdapter(n.deps());
    const [x, y] = await Promise.all([call(a, "GET", "/settings"), call(a, "GET", "/settings")]);
    expect(x.body.public_key).toBe(y.body.public_key);
    expect((await call(a, "GET", "/settings")).body.public_key).toBe(x.body.public_key);
    await h.handler.drain();
  });
});

describe("PUT /settings", () => {
  it("is refused while removing", async () => {
    const { h, n } = await world();
    const a = createNinetyAdapter(n.deps());
    const g = await call(a, "GET", "/settings");
    await h.store.putMeta("state", "removing");
    expect(await call(a, "PUT", "/settings", { rev: g.body.rev, values: g.body.values })).toEqual({ status: 409, body: { error: "invalid_state", state: "removing" } });
    await h.handler.drain();
  });

  it("PUT with a stale rev is 409 stale_settings", async () => {
    const { h, n } = await world();
    const a = createNinetyAdapter(n.deps());
    const g = await call(a, "GET", "/settings");
    const r = await call(a, "PUT", "/settings", { rev: g.body.rev - 1, values: { ...g.body.values, poll_minutes: 30 } });
    expect(r).toEqual({ status: 409, body: { error: "stale_settings" } });
    expect(await h.store.getSettings()).toMatchObject({ rev: 1, settings: { poll_minutes: 5 } });
    await h.handler.drain();
  });

  it("PUT with a sealed secret for another rev is 422 on the token field", async () => {
    const { h, n } = await world();
    const a = createNinetyAdapter(n.deps());
    const { form, token } = await sealed(a, "tok-new", 7);
    const r = await call(a, "PUT", "/settings", { rev: form.rev, values: form.values, sealed_secrets: { token } });
    expect(r.status).toBe(422);
    expect(r.body.error).toBe("invalid_settings");
    expect(r.body.errors.map((e: { field: string }) => e.field)).toEqual(["token"]);
    expect(await h.store.getSecret("token")).toBeNull();
    expect((await h.store.getSettings()).rev).toBe(1);
    await h.handler.drain();
  });

  it("saves the settings and a token Ninety accepts, and answers the new rev", async () => {
    const { h, n } = await world();
    const a = createNinetyAdapter(n.deps());
    const { form, token } = await sealed(a, "tok-new");
    const r = await call(a, "PUT", "/settings", { rev: form.rev, values: { ...form.values, poll_minutes: 15 }, sealed_secrets: { token } });
    expect(r).toEqual({ status: 200, body: { rev: 2 } });
    expect(await h.store.getSecret("token")).toBe("tok-new");
    expect(await h.store.getMeta(IDENTITY_META)).toContain("aaaaaaaaaaaaaaaaaaaaaaa9");
    expect(await h.store.getSettings()).toMatchObject({ rev: 2, settings: { poll_minutes: 15 } });
    expect((await call(a, "GET", "/settings")).body.values.token).toEqual({ set: true, expires: null });
    await h.handler.drain();
  });

  it("a token save whose request was given up while Ninety answered stores nothing", async () => {
    const { h, n } = await world();
    const a = createNinetyAdapter(n.deps());
    const { form, token } = await sealed(a, "tok-new");
    const abort = new AbortController();
    const d = n.deps();
    // The server gives up (its 10 s deadline) while Ninety is still answering.
    const slow = createNinetyAdapter({
      ...d,
      ninety: (t, o) => {
        const c = d.ninety(t, o);
        return {
          ...c,
          usersByEmail: async (email: string) => {
            abort.abort();
            return c.usersByEmail(email);
          },
        };
      },
    });
    const put = request("PUT", "/settings", { rev: form.rev, values: { ...form.values, poll_minutes: 15 }, sealed_secrets: { token } }, {}, abort.signal);
    expect((await slow.relay(put)).status).toBe(409);
    expect(await h.store.getSecret("token")).toBeNull();
    expect(await h.store.getMeta(IDENTITY_META)).toBeNull();
    expect((await h.store.getSettings()).rev).toBe(form.rev);
    await h.handler.drain();
  });

  describe("a token save is bounded inside the server's deadline without the signal", () => {
    const tokenPut = async (a: NinetyAdapter) => {
      const { form, token } = await sealed(a, "tok-new");
      return request("PUT", "/settings", { rev: form.rev, values: { ...form.values, poll_minutes: 15 }, sealed_secrets: { token } });
    };

    it("gives up (busy) when the chain is held longer than the token wait, though the action wait is longer", async () => {
      const { h, n, inPass, go } = await heldPass();
      const a = createNinetyAdapter(n.deps(), { actionWaitMs: 5000, tokenWaitMs: 20 });
      const before = await h.store.getSecret("token");
      const put = await tokenPut(a);
      const ticking = a.tick(NOW);
      await inPass;
      const t0 = Date.now();
      expect((await a.relay(put)).status).toBe(409);
      expect(Date.now() - t0).toBeLessThan(1000);
      go();
      await ticking;
      expect(await h.store.getSecret("token")).toBe(before);
      await h.handler.drain();
    });

    it("an action without a token still waits the action wait", async () => {
      const { n, inPass, go } = await heldPass();
      const a = createNinetyAdapter(n.deps(), { actionWaitMs: 300, tokenWaitMs: 20 });
      const ticking = a.tick(NOW);
      await inPass;
      const acting = a.relay(request("POST", "/actions/pause", {}));
      await new Promise((r) => setTimeout(r, 60));
      go();
      await ticking;
      expect((await acting).status).toBe(200);
    });

    it("gives up when Ninety takes longer than the check's deadline, and saves nothing", async () => {
      const { h, n } = await world();
      const d = n.deps();
      const hang = createNinetyAdapter({
        ...d,
        ninety: (t, o) => {
          const c = d.ninety(t, o);
          return { ...c, usersByEmail: () => new Promise(() => {}) };
        },
      }, { tokenCheckTotalMs: 30 });
      const before = await h.store.getSecret("token");
      const t0 = Date.now();
      const r = await read(await hang.relay(await tokenPut(hang)));
      expect(Date.now() - t0).toBeLessThan(1000);
      expect(r.status).toBe(422);
      expect(r.body.errors.map((e: { field: string }) => e.field)).toEqual(["token"]);
      expect(await h.store.getSecret("token")).toBe(before);
      await h.handler.drain();
    });

    it("the total deadline aborts the check's signal, so no later request starts", async () => {
      const { n } = await world();
      const d = n.deps();
      let signal: AbortSignal | undefined;
      const hang = createNinetyAdapter(
        {
          ...d,
          ninety: (t, o) => {
            signal = o?.signal;
            return { ...d.ninety(t, o), usersByEmail: () => new Promise(() => {}) };
          },
        },
        { tokenCheckTotalMs: 30 },
      );
      expect(signal).toBeUndefined();
      await hang.relay(await tokenPut(hang));
      expect(signal).toBeDefined();
      expect(signal?.aborted).toBe(true);
    });

    it("hands each Ninety request the short timeout", async () => {
      const { h, n } = await world();
      const d = n.deps();
      const seen: (number | undefined)[] = [];
      const a = createNinetyAdapter({ ...d, ninety: (t, o) => (seen.push(o?.timeoutMs), d.ninety(t, o)) }, { tokenCheckTimeoutMs: 1234 });
      expect((await a.relay(await tokenPut(a))).status).toBe(200);
      expect(seen).toContain(1234);
      await h.handler.drain();
    });
  });

  it("a save refused as stale stores no identity and no token", async () => {
    const { h, n } = await world();
    const a = createNinetyAdapter(n.deps());
    const { form, token } = await sealed(a, "tok-new");
    // Another process saved between this one's rev check and its save.
    h.store.putSettings = async (_s, rev) => {
      throw new StaleSettings(rev + 1, rev);
    };
    const r = await call(a, "PUT", "/settings", { rev: form.rev, values: { ...form.values, poll_minutes: 15 }, sealed_secrets: { token } });
    expect(r).toEqual({ status: 409, body: { error: "stale_settings" } });
    expect(await h.store.getMeta(IDENTITY_META)).toBeNull();
    expect(await h.store.getSecret("token")).toBeNull();
    await h.handler.drain();
  });

  it("a token Ninety refuses is 422 on the token field and nothing is saved", async () => {
    const { h, n } = await world();
    h.ninety.usersByEmail = async () => {
      throw new NinetyError("unauthorized", "refused", 401);
    };
    const a = createNinetyAdapter(n.deps());
    const { form, token } = await sealed(a, "tok-bad");
    const r = await call(a, "PUT", "/settings", { rev: form.rev, values: { ...form.values, poll_minutes: 15 }, sealed_secrets: { token } });
    expect(r.status).toBe(422);
    expect(r.body.errors.map((e: { field: string }) => e.field)).toEqual(["token"]);
    expect(await h.store.getSecret("token")).toBeNull();
    expect(await h.store.getSettings()).toMatchObject({ rev: 1, settings: { poll_minutes: 5 } });
    await h.handler.drain();
  });

  it("answers invalid values as field errors", async () => {
    const { h, n } = await world();
    const a = createNinetyAdapter(n.deps());
    const g = await call(a, "GET", "/settings");
    const r = await call(a, "PUT", "/settings", { rev: g.body.rev, values: { ...g.body.values, poll_minutes: 1, surprise: true } });
    expect(r.status).toBe(422);
    expect(r.body.errors.map((e: { field: string }) => e.field).sort()).toEqual(["poll_minutes", "surprise"]);
    await h.handler.drain();
  });

  it("takes the current writes from the store, never from the request", async () => {
    const { h, n } = await world();
    const { settings, rev } = await h.store.getSettings();
    await saveSettings(h.store, { ...settings, writes: ["title"] }, rev);
    const a = createNinetyAdapter(n.deps());
    const g = await call(a, "GET", "/settings");
    // The same fields, kept while saving something else: no dry run needed.
    expect((await call(a, "PUT", "/settings", { rev: g.body.rev, values: { ...g.body.values, poll_minutes: 10 } })).status).toBe(200);
    // A body can't say what the current writes are, or that a dry run finished.
    const r = await call(a, "PUT", "/settings", {
      rev: g.body.rev + 1,
      values: { ...g.body.values, writes: ["title", "due"] },
      currentWrites: ["title", "due"],
      dryRunCompleted: true,
    });
    expect(r.status).toBe(422);
    expect(r.body.errors.map((e: { field: string }) => e.field)).toEqual(["writes"]);
    await h.handler.drain();
  });
});

describe("POST /actions", () => {
  it("enable without a saved token is 422 token_missing and changes nothing", async () => {
    const { h, n } = await world();
    const a = createNinetyAdapter(n.deps());
    expect(await call(a, "POST", "/actions/enable", {}, { "x-potem-adapter-token": "pad_first" })).toEqual({ status: 422, body: { error: "token_missing" } });
    expect(await h.store.getSecret("credential")).toBeNull();
    expect(await localState(h.store)).toBe("off");
    await h.handler.drain();
  });

  it("a retried enable replaces the stored credential", async () => {
    const { h, n } = await world();
    await h.store.putSecret("token", "tok");
    const a = createNinetyAdapter(n.deps());
    expect(await call(a, "POST", "/actions/enable", {}, { "x-potem-adapter-token": "pad_first" })).toEqual({ status: 200, body: { state: "enabling" } });
    expect(await h.store.getSecret("credential")).toBe("pad_first");
    // The server didn't keep that enable; the owner's next one reaches an adapter still enabling.
    expect(await call(a, "POST", "/actions/enable", {}, { "x-potem-adapter-token": "pad_second" })).toEqual({ status: 200, body: { state: "enabling" } });
    expect(await h.store.getSecret("credential")).toBe("pad_second");
    await h.handler.drain();
  });

  it("enable forgets the last report, so the next one is sent", async () => {
    const { h, n } = await active();
    await h.store.putSecret("token", "tok");
    await h.store.putMeta("state", "error");
    await h.store.putMeta("reported", JSON.stringify({ state: "active", synced_fields: [] }));
    const a = createNinetyAdapter(n.deps());
    expect((await call(a, "POST", "/actions/enable", {}, { "x-potem-adapter-token": h.token })).status).toBe(200);
    expect(await h.store.getMeta("reported")).toBe("");
    await h.handler.drain();
  });

  it("passes the credential only to enable", async () => {
    const { h, n } = await active();
    await h.store.putMeta("state", "error");
    const a = createNinetyAdapter(n.deps());
    expect((await call(a, "POST", "/actions/pause", {}, { "x-potem-adapter-token": "pad_other" })).body).toEqual({ state: "paused" });
    expect(await h.store.getSecret("credential")).toBe(h.token);
    await h.handler.drain();
  });
});

describe("the tick and a pass cut short by its budget", () => {
  it("an active adapter whose last pass ran out of budget goes on at the next tick, not at the poll time", async () => {
    const { h, n } = await world(Array.from({ length: 40 }, (_, i) => todo(i + 1)));
    await n.enabled("active");
    const a = createNinetyAdapter({ ...n.deps(), budget: { potem: 4, ninety: 1000 } });
    await a.tick(NOW);
    expect(JSON.parse((await h.store.getMeta("last_pass"))!).errors).toBeGreaterThan(0);
    const before = h.requests.length;
    await a.tick(at(MIN));
    expect(h.requests.length).toBeGreaterThan(before);
    await h.handler.drain();
  });
});

describe("a budget too small to get anywhere", () => {
  it("shows budget_too_small in the status until a pass moves forward", async () => {
    const { h, n } = await world(Array.from({ length: 5 }, (_, i) => todo(i + 1)));
    await n.enabled("enabling");
    const small = createNinetyAdapter({ ...n.deps(), budget: { potem: 0, ninety: 1000 } });
    await small.tick(NOW);
    expect((await call(small, "GET", "/settings")).body.status.budget_too_small).toBe(true);
    const fine = createNinetyAdapter({ ...n.deps(), budget: { potem: 1000, ninety: 1000 } });
    await fine.tick(at(MIN));
    expect((await call(fine, "GET", "/settings")).body.status.budget_too_small).toBe(false);
    await h.handler.drain();
  });
});

describe("the tick", () => {
  it("tick moves enabling to active", async () => {
    const { h, n } = await world();
    await n.enabled("enabling");
    const a = createNinetyAdapter(n.deps());
    await a.tick(NOW);
    expect(await localState(h.store)).toBe("active");
    expect(h.task(createdFor(1))).not.toBeNull();
    expect((await h.core.adapterStates()).map((s) => s.state)).toEqual(["active"]);
    await h.handler.drain();
  });

  it("tick does nothing while paused", async () => {
    const { h, n } = await active();
    const a = createNinetyAdapter(n.deps());
    expect((await call(a, "POST", "/actions/pause", {})).body).toEqual({ state: "paused" });
    const builds = n.builds.length;
    h.requests.length = 0;
    await a.tick(at(60 * MIN));
    expect(n.builds.length).toBe(builds);
    expect(h.requests).toEqual([]);
    expect(await localState(h.store)).toBe("paused");
    await h.handler.drain();
  });

  it("tick does nothing while off", async () => {
    const { h, n } = await world();
    const a = createNinetyAdapter(n.deps());
    await a.tick(NOW);
    expect(n.builds).toEqual([]);
    expect(h.requests).toEqual([]);
    await h.handler.drain();
  });

  it("tick runs a pass while active only when poll_minutes says it is due", async () => {
    const { h, n } = await active();
    const a = createNinetyAdapter(n.deps());
    const passes = () => n.builds.length;
    let before = passes();
    await a.tick(NOW);
    expect(passes()).toBeGreaterThan(before);
    before = passes();
    await a.tick(at(MIN));
    await a.tick(at(4 * MIN));
    expect(passes()).toBe(before);
    await a.tick(at(5 * MIN));
    expect(passes()).toBeGreaterThan(before);
    expect((await call(a, "GET", "/settings")).body.status.last_pass).toMatchObject({ at: at(5 * MIN).toISOString(), stopped: null });
    await h.handler.drain();
  });

  it("tick drives removal forward", async () => {
    const todos = Array.from({ length: 30 }, (_, i) => todo(i + 1));
    const { h, n } = await active(todos);
    // Each read of the clock is 15 s later: a tick stops after 20 s of removal.
    let t = NOW.getTime();
    const deps = { ...n.deps(), now: () => new Date((t += 15_000)) };
    const a = createNinetyAdapter(deps);
    expect((await call(a, "POST", "/actions/remove", { confirm: "Ninety.io" })).body).toMatchObject({ state: "removing" });
    await a.tick(NOW);
    expect(await localState(h.store)).toBe("removing");
    expect(h.task(createdFor(1))).toBeNull();
    expect(h.task(createdFor(30))).toBeNull();
    expect((await call(a, "GET", "/settings")).body.status.removal).toEqual({ done: 30, total: 30 });
    await a.tick(at(MIN));
    expect(await localState(h.store)).toBe("off");
    expect(await h.store.getSecret("token")).toBeNull();
    expect(await h.core.adapterStates()).toEqual([]);
    await h.handler.drain();
  });

  it("tick resends a report the server deferred", async () => {
    const { h, n } = await active();
    const real = h.potem.reportSelf;
    h.potem.reportSelf = async () => {
      throw new PotemError(409, "invalid_state");
    };
    const a = createNinetyAdapter(n.deps());
    expect((await call(a, "POST", "/actions/pause", {})).body).toEqual({ state: "paused" });
    expect((await h.core.adapterStates()).map((s) => s.state)).toEqual(["active"]);
    // Still deferred: tried again next tick, not an error.
    await a.tick(NOW);
    expect(await localState(h.store)).toBe("paused");
    h.potem.reportSelf = real;
    await a.tick(at(MIN));
    expect((await h.core.adapterStates()).map((s) => s.state)).toEqual(["paused"]);
    await h.handler.drain();
  });

  it("tick sends a token warning not yet sent", async () => {
    const { h, n } = await active();
    await h.store.putMeta(
      "token_warning",
      JSON.stringify({ key: "refused:x", sid: "0190a1b2-c3d4-7e5f-8a9b-00000000e777", done: false, update: false, title: "Ninety sync paused: the token was refused", note: "n" }),
    );
    await h.store.putMeta("state", "error");
    const a = createNinetyAdapter(n.deps());
    await a.tick(NOW);
    const warning = (await h.tasksIn(LIST_A)).find((t) => t.source?.external_id?.startsWith("warning-token"));
    expect(warning?.title).toBe("Ninety sync paused: the token was refused");
    await h.handler.drain();
  });
});

describe("a token on hold", () => {
  const refuse = (n: Awaited<ReturnType<typeof world>>["n"]) => {
    let calls = 0;
    n.over.queryTodos = async () => {
      calls++;
      throw new NinetyError("unauthorized", "refused", 401);
    };
    return () => calls;
  };

  it("a refused token is tried again every 6 hours, not every poll", async () => {
    const { h, n } = await active();
    const calls = refuse(n);
    const a = createNinetyAdapter(n.deps());
    await a.tick(at(10 * MIN));
    expect(calls()).toBe(1);
    expect((await call(a, "GET", "/settings")).body.status).toMatchObject({ state: "active", token_needed: "refused" });
    for (let m = 20; m < 360; m += 30) await a.tick(at(m * MIN));
    expect(calls()).toBe(1);
    await a.tick(at(371 * MIN));
    expect(calls()).toBe(2);
    expect(await localState(h.store)).toBe("active");
    await h.handler.drain();
  });

  it("a settings save tries the token at the next due tick", async () => {
    const { h, n } = await active();
    const calls = refuse(n);
    const a = createNinetyAdapter(n.deps());
    await a.tick(at(10 * MIN));
    const g = await call(a, "GET", "/settings");
    expect((await call(a, "PUT", "/settings", { rev: g.body.rev, values: g.body.values })).status).toBe(200);
    await a.tick(at(16 * MIN));
    expect(calls()).toBe(2);
    await h.handler.drain();
  });

  it("a new token ends the hold", async () => {
    const { h, n } = await active();
    const calls = refuse(n);
    const a = createNinetyAdapter(n.deps());
    await a.tick(at(10 * MIN));
    delete n.over.queryTodos;
    const { form, token } = await sealed(a, "tok-new");
    expect((await call(a, "PUT", "/settings", { rev: form.rev, values: form.values, sealed_secrets: { token } })).status).toBe(200);
    expect((await call(a, "GET", "/settings")).body.status.token_needed).toBeNull();
    expect(calls()).toBe(1);
    await h.handler.drain();
  });

  it("an expired date holds without calling Ninety, and a new token needs a later date", async () => {
    const { h, n } = await active();
    const { settings, rev } = await h.store.getSettings();
    await saveSettings(h.store, { ...settings, token_expires: "2026-12-03" }, rev);
    const a = createNinetyAdapter(n.deps());
    const builds = n.builds.length;
    await a.tick(at(10 * MIN));
    await a.tick(at(20 * MIN));
    expect(n.builds.length).toBe(builds);
    const g = (await call(a, "GET", "/settings")).body;
    expect(g.status).toMatchObject({ state: "active", token_needed: "expired" });
    const { form, token } = await sealed(a, "tok-new");
    const refused = await call(a, "PUT", "/settings", { rev: form.rev, values: form.values, sealed_secrets: { token } });
    expect(refused.status).toBe(422);
    expect(refused.body.errors.map((e: { field: string }) => e.field)).toEqual(["token_expires"]);
    const again = await sealed(a, "tok-new");
    const ok = await call(a, "PUT", "/settings", { rev: again.form.rev, values: { ...again.form.values, token_expires: "2027-03-01" }, sealed_secrets: { token: again.token } });
    expect(ok.status).toBe(200);
    expect((await call(a, "GET", "/settings")).body.status.token_needed).toBeNull();
    await a.tick(at(30 * MIN));
    expect(n.builds.length).toBeGreaterThan(builds);
    await h.handler.drain();
  });

  const problem = async (h: Awaited<ReturnType<typeof world>>["h"]) => (await h.core.adapterStates())[0]?.problem;
  const warning = async (h: Awaited<ReturnType<typeof world>>["h"]) =>
    (await h.tasksIn(LIST_A)).filter((t) => t.source?.external_id?.startsWith("warning-token"));

  it("reports the hold to the server as its problem, and clears it when the token works", async () => {
    const { h, n } = await active();
    refuse(n);
    const a = createNinetyAdapter(n.deps());
    await a.tick(at(10 * MIN));
    expect(await problem(h)).toBe("token_refused");
    delete n.over.queryTodos;
    expect((await call(a, "POST", "/actions/test_token")).status).toBe(200);
    await a.tick(at(16 * MIN));
    expect(await problem(h)).toBeNull();
    await h.handler.drain();
  });

  it("completes the paused warning task once the token works again", async () => {
    const { h, n } = await active();
    refuse(n);
    const a = createNinetyAdapter(n.deps());
    await a.tick(at(10 * MIN));
    expect((await warning(h)).map((t) => t.status)).toEqual(["notStarted"]);
    delete n.over.queryTodos;
    await call(a, "POST", "/actions/test_token");
    await a.tick(at(16 * MIN));
    expect((await warning(h)).map((t) => t.status)).toEqual(["completed"]);
    // Done once: a later tick sends nothing more.
    await a.tick(at(40 * MIN));
    expect((await warning(h)).map((t) => t.status)).toEqual(["completed"]);
    await h.handler.drain();
  });

  it("reports an expired date as token_expired", async () => {
    const { h, n } = await active();
    const { settings, rev } = await h.store.getSettings();
    await saveSettings(h.store, { ...settings, token_expires: "2026-12-03" }, rev);
    const a = createNinetyAdapter(n.deps());
    await a.tick(at(10 * MIN));
    expect(await problem(h)).toBe("token_expired");
    await h.handler.drain();
  });
});

describe("one thing at a time", () => {
  it("an owner's action waits for a pass in progress", async () => {
    const { h, n, inPass, go } = await heldPass();
    const a = createNinetyAdapter(n.deps());
    const ticking = a.tick(NOW);
    await inPass;
    const acting = a.relay(request("POST", "/actions/pause", {}));
    await new Promise((r) => setTimeout(r, 30));
    expect(await localState(h.store)).toBe("active");
    go();
    await ticking;
    expect((await read(await acting)).body).toEqual({ state: "paused" });
    expect(await localState(h.store)).toBe("paused");
    await h.handler.drain();
  });

  it("an action that can't start in time answers busy and never runs", async () => {
    const { h, n, inPass, go } = await heldPass();
    const a = createNinetyAdapter(n.deps(), { actionWaitMs: 20 });
    const ticking = a.tick(NOW);
    await inPass;
    expect(await call(a, "POST", "/actions/pause", {})).toEqual({ status: 409, body: { error: "busy", retry: true } });
    go();
    await ticking;
    expect(await localState(h.store)).toBe("active");
    await h.handler.drain();
  });

  it("an action whose request was given up while waiting never runs", async () => {
    const { h, n, inPass, go } = await heldPass();
    const a = createNinetyAdapter(n.deps());
    const ticking = a.tick(NOW);
    await inPass;
    const abort = new AbortController();
    const acting = a.relay(request("POST", "/actions/pause", {}, {}, abort.signal));
    abort.abort();
    go();
    await ticking;
    expect((await acting).status).toBe(409);
    expect(await localState(h.store)).toBe("active");
    await h.handler.drain();
  });
});

describe("remove inside the server's deadline", () => {
  // The feed read the removal plan makes, held for `ms`.
  const slowFeed = (h: Awaited<ReturnType<typeof setup>>, ms: number) => {
    const changes = h.potem.changes;
    h.potem.changes = async (c) => {
      await new Promise((r) => setTimeout(r, ms));
      return changes(c);
    };
  };

  it("a confirm whose plan outlasts the action budget is busy and never enters removing", async () => {
    const { h, n } = await active();
    slowFeed(h, 150);
    const a = createNinetyAdapter(n.deps(), { actionBudgetMs: 50 });
    expect(await call(a, "POST", "/actions/remove", { confirm: "Ninety.io" })).toEqual({ status: 409, body: { error: "busy", retry: true } });
    expect(await localState(h.store)).toBe("active");
    expect(await h.store.getMeta("remove_plan")).toBeNull();
    await h.handler.drain();
  });

  it("a preview whose plan outlasts the action budget is busy", async () => {
    const { h, n } = await active();
    slowFeed(h, 150);
    const a = createNinetyAdapter(n.deps(), { actionBudgetMs: 50 });
    expect(await call(a, "POST", "/actions/remove", {})).toEqual({ status: 409, body: { error: "busy", retry: true } });
    await h.handler.drain();
  });

  it("a confirm whose request was given up while the plan was read never enters removing", async () => {
    const { h, n } = await active();
    slowFeed(h, 100);
    const a = createNinetyAdapter(n.deps());
    const abort = new AbortController();
    const acting = a.relay(request("POST", "/actions/remove", { confirm: "Ninety.io" }, {}, abort.signal));
    setTimeout(() => abort.abort(), 20);
    expect((await read(await acting)).status).toBe(409);
    expect(await localState(h.store)).toBe("active");
    await h.handler.drain();
  });

  it("a confirm inside the budget still removes", async () => {
    const { h, n } = await active();
    const a = createNinetyAdapter(n.deps(), { actionBudgetMs: 5_000 });
    expect((await call(a, "POST", "/actions/remove", { confirm: "Ninety.io" })).body).toMatchObject({ state: "removing" });
    await h.handler.drain();
  });
});

describe("POST /forget", () => {
  it("wipes the adapter's whole store without calling Potem or Ninety", async () => {
    const { h, n } = await active([todo(1), todo(2)]);
    await h.store.putMeta("last_pass", "{}");
    const a = createNinetyAdapter(n.deps());
    h.requests.length = 0;
    const builds = n.builds.length;
    const r = await call(a, "POST", "/forget");
    expect(r.status).toBe(200);
    expect(h.requests).toEqual([]);
    expect(n.builds.length).toBe(builds);
    expect(await h.store.getSecret("token")).toBeNull();
    expect(await h.store.getSecret("credential")).toBeNull();
    expect(await h.store.getSecret("private_key")).toBeNull();
    expect(await h.store.snapshots()).toEqual([]);
    expect(await h.store.getMeta("last_pass")).toBeNull();
    expect(await localState(h.store)).toBe("off");
    expect((await h.store.getSettings()).rev).toBe(0);
    await h.handler.drain();
  });

  it("waits for a pass in progress, so the pass can't write into a wiped store", async () => {
    const { h, n, inPass, go } = await heldPass();
    const a = createNinetyAdapter(n.deps());
    const ticking = a.tick(NOW);
    await inPass;
    const forgetting = a.relay(request("POST", "/forget"));
    await new Promise((r) => setTimeout(r, 30));
    expect((await h.store.snapshots()).length).toBe(1);
    go();
    await ticking;
    expect((await read(await forgetting)).status).toBe(200);
    expect(await h.store.snapshots()).toEqual([]);
    expect(await h.store.getSecret("token")).toBeNull();
    await h.handler.drain();
  });

  it("is busy, and wipes nothing, when it can't start in time", async () => {
    const { h, n, inPass, go } = await heldPass();
    const a = createNinetyAdapter(n.deps(), { actionWaitMs: 20 });
    const ticking = a.tick(NOW);
    await inPass;
    expect(await call(a, "POST", "/forget")).toEqual({ status: 409, body: { error: "busy", retry: true } });
    go();
    await ticking;
    expect(await h.store.getSecret("token")).toBe("tok");
    await h.handler.drain();
  });

  it("is not an owner action: /actions/forget is unknown", async () => {
    const { h, n } = await active();
    const a = createNinetyAdapter(n.deps());
    expect((await call(a, "POST", "/actions/forget")).status).toBe(422);
    expect(await h.store.getSecret("token")).toBe("tok");
    await h.handler.drain();
  });
});

describe("enable again after the server removed the adapter alone", () => {
  it("adopts the tasks again by their marked links and syncs them", async () => {
    const { h, n } = await active([todo(1), todo(2)]);
    const a = createNinetyAdapter(withCredentials(h, n.deps()));
    await h.core.deleteAdapter("ninety");
    await a.tick(NOW);
    expect(await localState(h.store)).toBe("error");

    // The owner deletes task 2's link meanwhile: nothing marks it as the to-do's.
    await h.core.applyStandalone({ op: "link.delete", link: h.task(createdFor(2))!.links[0].id });

    // The adapter dropped its token with the credential; the owner pastes it again.
    expect(await h.store.getSecret("token")).toBeNull();
    await h.store.putSecret("token", "tok");

    // The owner enables it again on the server.
    const begun = await h.core.beginAdapterEnable("ninety");
    if (!begun.ok) throw new Error("enable refused");
    const minted = await h.core.mintAdapterCredential("ninety");
    expect((await call(a, "POST", "/actions/enable", {}, { "x-potem-adapter-token": minted.token })).status).toBe(200);
    expect(await h.core.commitAdapterEnable("ninety", minted.pendingHash, begun.startedMs)).toBe(true);

    // Its scope is empty until the owner saves the settings again: every
    // task is out of reach and nothing is sent for any of them.
    await a.tick(at(MIN));
    expect((await h.store.snapshot(snapId(1)))?.missing).toBe(true);

    await h.core.addAdapterScope("ninety", [LIST_A, LIST_B]);
    n.todos[0].title = "Edited in Ninety";
    n.todos[1].title = "Also edited in Ninety";
    await a.tick(at(20 * MIN));
    expect(await localState(h.store)).toBe("active");
    expect((await h.core.adapterStates()).map((s) => s.state)).toEqual(["active"]);
    // Task 1 is the adapter's again, and syncs.
    expect(await h.core.taskSource(createdFor(1))).toMatchObject({ adapter_id: "ninety", external_id: todoId(1) });
    expect((await h.store.snapshot(snapId(1)))?.missing).toBe(false);
    expect(h.task(createdFor(1))?.title).toBe("Edited in Ninety");
    // Task 2 has no link to adopt it by: it stays the owner's, untouched.
    expect(await h.core.taskSource(createdFor(2))).toBeNull();
    expect((await h.store.snapshot(snapId(2)))?.missing).toBe(true);
    expect(h.task(createdFor(2))?.title).toBe("To-do 2");
    await h.handler.drain();
  });
});
