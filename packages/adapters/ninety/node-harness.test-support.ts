// The harness the Node-handler tests share (inbound.node.test.ts,
// rocks.node.test.ts): the real Node host handler, in process. The adapter
// reaches the server only through the adapter door (createHandler().adapterApi)
// with a minted credential, in standalone mode. Ninety is a stub NinetyClient;
// nothing here makes a request to Ninety. Test support, run only by vitest on
// Node: boundary.test.ts leaves *.test-support.ts out.
import { vi } from "vitest";
import { NinetyError, type NinetyClient } from "@potem/ninety/client";
import type { NinetyTodo, NinetyUser } from "@potem/ninety/types";
import { openDatabase } from "../../../workers/server/src/hosts/node/sqlite-db";
import { prepareNodeEnv, type NodeEnv } from "../../../workers/server/src/hosts/node/env";
import { createHandler } from "../../../workers/server/src/hosts/node/http";
import { createdSid, syncInbound, type InboundReport } from "./inbound";
import { createMemoryStore } from "./memory-store";
import { createPotemApi } from "./potem-api";
import type { FeedTask, Mutation, NinetySettings, PotemApi } from "./ports";
import { DEFAULT_SETTINGS } from "./settings";

export const LINK_PATTERN = "^https://app\\.ninety\\.io/company/[0-9a-f]{24}/(todos|rocks)/[0-9a-f]{24}$";
export const ADAPTERS = JSON.stringify([{ id: "ninety", name: "Ninety.io", icon: "ninety", link_pattern: LINK_PATTERN }]);
export const ORIGIN = "https://srv.test";
export const COMPANY = "aaaaaaaaaaaaaaaaaaaaaaa0";
export const ME = "aaaaaaaaaaaaaaaaaaaaaaa9";
export const TEAM_A = "bbbbbbbbbbbbbbbbbbbbbbb1";
export const TEAM_B = "bbbbbbbbbbbbbbbbbbbbbbb2";
export const sid = (k: number) => `0190a1b2-c3d4-7e5f-8a9b-00000000e${String(k).padStart(3, "0")}`;
export const LIST_A = sid(901);
export const LIST_B = sid(902);
export const NOW = new Date(Date.UTC(2026, 11, 3, 12));
export const todoId = (n: number) => `cccccccccccccccccccc${n.toString(16).padStart(4, "0")}`;
export const urlOf = (n: number) => `https://app.ninety.io/company/${COMPANY}/todos/${todoId(n)}`;

export function todo(n: number, over: Partial<NinetyTodo> = {}): NinetyTodo {
  return {
    id: todoId(n),
    title: `To-do ${n}`,
    description: "",
    dueDate: null,
    isPersonal: false,
    completed: false,
    archived: false,
    teamId: TEAM_A,
    userId: ME,
    companyId: COMPANY,
    createdDate: "2026-11-01T09:00:00.000Z",
    updatedDate: "2026-11-01T09:00:00.000Z",
    comments: [],
    ...over,
  };
}

// The owner as Ninety's GET /users?email= returns them.
export const OWNER: NinetyUser = { id: ME, primaryEmail: "Owner@Example.com", firstName: "Owner", lastName: "Example", teamIds: [TEAM_A, TEAM_B] };

// Default answers for the calls the identity check and the deletion pass
// make: an admin with no deletions, and a GET by id that fails (unknown: keep
// the task). The rock reads aren't expected unless a test supplies them.
// Tests replace them through setup's `ninety`.
export type Gone = Pick<NinetyClient, "usersByEmail" | "companyTodos" | "getTodo" | "queryRocks" | "getRock" | "rockMilestones" | "getMilestone" | "companyMilestones">;
const notExpected = (what: string) => async (): Promise<never> => {
  throw new Error(`${what} not expected`);
};
export const defaultGone = (): Gone => ({
  usersByEmail: async () => [OWNER],
  companyTodos: async () => [],
  getTodo: async () => {
    throw new NinetyError("server", "stub", 503);
  },
  queryRocks: notExpected("queryRocks"),
  getRock: notExpected("getRock"),
  rockMilestones: notExpected("rockMilestones"),
  getMilestone: notExpected("getMilestone"),
  // A member by default: the company milestone listing is admins' only.
  companyMilestones: async () => {
    throw new NinetyError("forbidden", "not an admin", 403);
  },
});

export function stubNinety(todos: NinetyTodo[], users: NinetyUser[] = [], over: Partial<Gone> = {}) {
  const calls = { users: 0 };
  const unused = () => {
    throw new Error("not used by inbound");
  };
  const client: NinetyClient = {
    teams: unused,
    ...defaultGone(),
    ...over,
    async users() {
      calls.users++;
      return users;
    },
    // Ninety returns team to-dos without isPersonal, personal ones with it.
    async queryTodos(q) {
      return structuredClone(todos.filter((t) => t.isPersonal === (q.isPersonal === true)));
    },
    updateTodo: unused,
  };
  return { client, calls };
}

export const settingsWith = (over: Partial<NinetySettings> = {}): NinetySettings => ({
  ...structuredClone(DEFAULT_SETTINGS),
  ninety_email: "owner@example.com",
  teams: { [TEAM_A]: { todos: LIST_A, rocks: null, milestones: "off" }, [TEAM_B]: { todos: LIST_B, rocks: null, milestones: "off" } },
  ...over,
});

export async function setup(o: { settings?: NinetySettings; scope?: string[] } = {}) {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const db = openDatabase(":memory:");
  const { env, core } = await prepareNodeEnv(db, {
    TIMEZONE: "UTC",
    OWNER_EMAIL: "owner@example.com",
    MS_TENANT_ID: "test-tenant",
    MS_CLIENT_ID: "test-client",
    MS_CLIENT_SECRET: "test-secret",
    SYNC_SOURCE: "standalone",
    ADAPTERS,
  });
  const handler = createHandler(env as NodeEnv, { publicOrigin: ORIGIN });
  await core.applyStandalone({ op: "list.create", sid: LIST_A, name: "Team A" });
  await core.applyStandalone({ op: "list.create", sid: LIST_B, name: "Team B" });
  const minted = await core.mintAdapterCredential("ninety");
  await core.commitAdapterCredential("ninety", minted.pendingHash);
  await core.addAdapterScope("ninety", o.scope ?? [LIST_A, LIST_B]);
  const { store, corrupt } = createMemoryStore({ sealKey: "test-seal-key-0123456789abcdef-0123456789" });
  await store.putSettings(o.settings ?? settingsWith(), 0);

  const requests: string[] = [];
  const sent: Mutation[][] = [];
  const cursors: (string | null)[] = [];
  const real = createPotemApi({
    origin: ORIGIN,
    credential: minted.token,
    send: (req) => {
      requests.push(`${req.method} ${new URL(req.url).pathname}`);
      return handler.adapterApi(req);
    },
  });
  // Recorded, and replaceable per test to inject a crash.
  const potem: PotemApi & { mutateHook?: (batch: Mutation[], n: number) => Promise<void> | void } = {
    changes: (c) => {
      cursors.push(c);
      return real.changes(c);
    },
    mutate: async (batch) => {
      sent.push(batch);
      const results = await real.mutate(batch);
      await potem.mutateHook?.(batch, sent.length);
      return results;
    },
    task: (s) => real.task(s),
    info: () => real.info(),
    reportSelf: (s) => real.reportSelf(s),
  };
  // Replaceable per test: the Ninety calls the identity check and the
  // deletion pass make.
  const ninety: Partial<Gone> = {};
  const run = (todos: NinetyTodo[], users: NinetyUser[] = [], now = NOW): Promise<InboundReport> =>
    syncInbound({ potem, ninety: stubNinety(todos, users, ninety).client, store, now });
  const task = (s: string): FeedTask | null => core.syncTask(s)?.data ?? null;
  const tasksIn = async (list: string) => {
    const page = await real.changes(null);
    if ("reset" in page) throw new Error("reset");
    const tasks = page.changes.flatMap((c) => (c.kind === "task" && !c.deleted ? [{ sid: c.id, ...(c.data as FeedTask) }] : []));
    return tasks.filter((t) => t.list_id === list);
  };
  const ops = () => sent.flat();
  return { db, core, handler, store, corrupt, potem, ninety, run, task, tasksIn, ops, sent, cursors, requests, token: minted.token };
}

export const createdFor = (n: number) => createdSid(`todo-${todoId(n)}`);
