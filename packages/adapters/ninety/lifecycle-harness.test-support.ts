// What the outbound and lifecycle tests share on top of the Node-handler
// harness (node-harness.test-support.ts): a stub Ninety whose to-dos the test
// edits and whose updateTodo is recorded, and the adapter's deps. Nothing
// here makes a request to Ninety. writes stays "off" unless a test sets it
// with setWrites. Test support, run only by vitest on Node.
import { NinetyError, type NinetyClient } from "@potem/ninety/client";
import type { NinetyTodo, UpdateTodo } from "@potem/ninety/types";
import { syncInbound } from "./inbound";
import { saveSettings } from "./lifecycle";
import { NOW, stubNinety, type setup } from "./node-harness.test-support";
import { syncOutbound } from "./outbound";
import type { AdapterDeps, AdapterStateName, NinetyFactory, Writes } from "./ports";

type Harness = Awaited<ReturnType<typeof setup>>;

export function ninetyWorld(h: Harness, initial: NinetyTodo[] = []) {
  const todos: NinetyTodo[] = structuredClone(initial);
  const builds: { allowWrites: boolean }[] = [];
  const updates: { id: string; patch: UpdateTodo }[] = [];
  const logs: { event: string; fields: Record<string, unknown> }[] = [];
  const over: { teams?: NinetyClient["teams"]; queryTodos?: NinetyClient["queryTodos"] } = {};
  const factory: NinetyFactory = (_token, o) => {
    const allow = o?.allowWrites === true;
    builds.push({ allowWrites: allow });
    const base = stubNinety(todos, [], h.ninety).client;
    return {
      ...base,
      teams: async () => (over.teams ? over.teams() : []),
      queryTodos: (q) => (over.queryTodos ? over.queryTodos(q) : base.queryTodos(q)),
      async updateTodo(id: string, patch: UpdateTodo) {
        if (!allow) throw new NinetyError("write_refused", "writes are off");
        updates.push({ id, patch: structuredClone(patch) });
        const t = todos.find((x) => x.id === id);
        if (!t) throw new NinetyError("not_found", "no such to-do", 404);
        if (patch.title !== undefined) t.title = patch.title;
        if (patch.description !== undefined) t.description = patch.description;
        if (patch.dueDate !== undefined) t.dueDate = patch.dueDate;
        if (patch.completed !== undefined) t.completed = patch.completed;
        if (patch.archived !== undefined) t.archived = patch.archived;
        return structuredClone(t);
      },
    };
  };
  const log = (event: string, fields: Record<string, unknown>) => logs.push({ event, fields });
  const deps = (now = NOW): AdapterDeps => ({ store: h.store, potem: () => h.potem, ninety: factory, now: () => now, log, name: "Ninety.io" });
  const inbound = (now = NOW) => syncInbound({ potem: h.potem, ninety: factory("tok"), store: h.store, now });
  const outbound = (now = NOW) => syncOutbound({ store: h.store, potem: h.potem, ninety: factory, token: "tok", now, log });
  const setWrites = async (w: Writes) => {
    const { settings, rev } = await h.store.getSettings();
    await saveSettings(h.store, { ...settings, writes: w }, rev);
  };
  // What enable leaves behind: the credential, the token, and a state.
  const enabled = async (state: AdapterStateName = "active") => {
    await h.store.putSecret("credential", h.token);
    await h.store.putSecret("token", "tok");
    await h.store.putMeta("state", state);
  };
  const writers = () => builds.filter((b) => b.allowWrites).length;
  return { todos, builds, updates, logs, over, factory, deps, inbound, outbound, setWrites, enabled, writers };
}
