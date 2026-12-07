// A stand-in BFF for `pnpm run web:dev` (and Playwright): always signed in,
// with the spike's synthetic feed (workers/web/spike/fixture.ts) behind
// /bff/api/sync/changes. Wired into workers/web/vite.config.ts for the dev
// server only; the build never loads it. Nothing here is real data.
//
// Besides the spike's feed it adds a default list and a few tasks that show
// every detail field (reminder, repeat, links, files, an html note and a
// hostile one), and gives some lists a theme colour.
//
// `vite preview` (a built app) also gets the BFF, and every response there
// carries the production page CSP, so a build can be checked against it.
//
// Dataset size: POTEM_FAKE_TOTAL (default 2400) tasks, POTEM_FAKE_OPEN
// (default 545) of them open.
//
// POST /bff/api/sync/mutations applies the task, My Day and step ops to the
// fixture (see applyMutation), and the list and group ops (applySidebarMutation),
// and appends each changed task, list or group to the feed, so the next pull
// sees it. Each batch's ops are logged to the dev server's console
// ("[fake-bff] mutations: …"), so a check can count what a gesture sent. The edits last until the server restarts or the date
// changes (the fixture is rebuilt each day).
//
// POST /bff/api/attachments takes an upload with the BFF's checks, adds
// { id: sid, name, size, content_type } to the task's attachments and appends
// the task to the feed. A repeat of a sid answers duplicate, as the server's
// does (docs/SYNC-API.md section 5.6). The bytes are counted and dropped.
// Each upload is logged ("[fake-bff] upload: <sid> …"). The mutation
// attachment.delete removes the file from its task.
//
// POST /bff/dev/fail-next-upload?status=503 (X-Potem: 1) makes the next
// upload answer that status once, after reading its body, so a check can
// watch the page retry with the same sid. Dev only, like everything here.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import type { Plugin } from "vite";
import { generateFeed, pageOf } from "../../../spike/fixture.ts";
import type { FeedChange, FeedList, FeedTask } from "../../sync/feed.ts";
import { todayIn } from "../loader.ts";
import { orderedSteps } from "../model.ts";
import { createFakeAdapter } from "./fake-adapter.ts";
import { compareKeysDesc, orderBetween } from "../../sync/order-key.ts";

const TIMEZONE = "America/New_York";
const DAY_MS = 86_400_000;
const SEED = 1;
const LISTS = 40;
/** base64url of 32 bytes, like the real BFF's, so importDataKey accepts it. Exported for build.test.ts, which checks no build contains it. */
export const DATA_KEY = "ZmFrZS1kZXYtZGF0YS1rZXktbm90LWEtc2VjcmV0LTA";
const CAPABILITIES = {
  my_day: true,
  step_order: true,
  sub_resources: true,
  list_appearance: true,
  list_appearance_write: true,
  attachment_download: true,
  attachment_upload: true,
  attachment_cache: false,
  theme_images: false,
  html_body: true,
  push: "none",
  source: "graph",
  adapters: true,
};

// The page CSP from workers/web/src/bff/headers.ts, with a made-up server
// origin. connect-src gets the preview server's own ws:// origin, derived
// from the request's Host as headers.ts derives wss:// from WEB_ORIGIN. A
// Host that isn't a plain host[:port] is left out rather than written into
// the header.
const pageCsp = (host: string | undefined) =>
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; " +
  `connect-src 'self'${host && /^[A-Za-z0-9.-]+(:[0-9]+)?$/.test(host) ? ` ws://${host}` : ""}; ` +
  "frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://server.example.com";

const THEMES = ["dark_blue", "dark_red", "dark_teal", "light_purple", "dark_green", null, "beach", null];

/** The showcase: a default list and tasks with every field set. Made-up text only. */
function showcase(today: string): FeedChange[] {
  const day = (offset: number) => new Date(Date.parse(today) + offset * DAY_MS).toISOString().slice(0, 10);
  let seq = 1_000_000;
  const base = {
    list_id: "showcase-list", status: "notStarted", importance: "normal", categories: [], start: null,
    reminder: { on: false, at: null }, completed_at: null, recurrence: null,
    created_at: `${day(-3)}T15:04:05Z`, modified_at: `${day(-1)}T15:04:05Z`,
    my_day: { committed_day: null, committed_order: null, postponed_day: null },
    subresources_complete: true, steps: [], links: [], attachments: [], source: null, body: null, due: null,
  } satisfies Omit<FeedTask, "title" | "order">;
  // Order keys are instants (later nearer the top), as the server's are: on
  // today's date, above the generated tasks, which start in 2025.
  const key = (second: number) => `${today}T00:00:${String(second).padStart(2, "0")}.0000000Z`;
  const task = (id: string, order: string, over: Partial<FeedTask> & { title: string }): FeedChange => ({
    kind: "task", id, seq: ++seq, deleted: false, field_clock: {}, data: { ...base, order, ...over },
  });
  const step = (id: string, title: string, checked: boolean, order: string | null = null) => ({
    id, title, checked, checked_at: null, created_at: `${day(-3)}T15:0${id.length % 10}:00Z`, order,
  });
  return [
    {
      kind: "list", id: "showcase-list", seq: ++seq, deleted: false,
      data: {
        name: "Tasks", sync: "todo", wellknown: "defaultList", is_owner: true, is_shared: false, group_id: null,
        sort_key: null, theme: { color: "dark_blue", background: null }, image_id: null, image_style: null,
      },
    },
    task("showcase-1", key(59), {
      title: "Plan the example offsite",
      importance: "high",
      due: day(0),
      reminder: { on: true, at: `${day(0)}T19:00:00Z` },
      recurrence: { pattern: { type: "weekly", interval: 1, daysOfWeek: ["monday", "thursday"] }, range: { type: "noEnd" } },
      my_day: { committed_day: today, committed_order: key(59), postponed_day: null },
      body: { type: "html", content: "<div>Agenda draft at https://example.com/agenda.</div><div><br></div><div>Questions to mailto:someone@example.com&nbsp;by Friday.</div>" },
      steps: [
        step("st-a", "Pick a date", true),
        step("st-b", "Set the budget", false),
        step("st-c", "Book the venue, a step with a title long enough to wrap onto a second line", false),
      ],
      links: [{ id: "ln-1", url: "https://example.com/ticket/42", title: "Ticket 42", app: "Example Desk", external_id: null }],
      attachments: [{ id: "att-1", name: "agenda.txt", size: 325, content_type: "text/plain" }],
    }),
    task("showcase-owned", `${today}T00:01:00.0000000Z`, {
      title: "Review the example quarterly goals",
      due: day(2),
      links: [
        { id: "ln-own", url: "https://ninety.example.com/todos/1001", title: "Ninety to-do", app: "Ninety", external_id: "ninety:1001" },
        { id: "ln-own-2", url: "https://example.com/ticket/9", title: "Ticket 9", app: "Example Desk", external_id: null },
      ],
      source: {
        adapter: "ninety", external_id: "1001", url: "https://ninety.example.com/todos/1001", name: "Ninety.io",
        comments: [
          { author: "Sam Example", at: `${day(-2)}T14:00:00Z`, edited_at: null, text: "Numbers are in https://example.com/goals. Please check." },
          { author: "Alex Example", at: `${day(-1)}T09:30:00Z`, edited_at: `${day(-1)}T09:45:00Z`, text: "<b>Looks right</b> to me." },
        ],
        comments_dropped: 0, body_unreadable: false,
      },
    }),
    task("showcase-2", key(58), {
      title: "A note that tries to run script",
      due: day(-1),
      body: { type: "html", content: '<img src=x onerror=alert(1)>Plain words stay.<script>alert(2)</script> <a href="javascript:alert(3)">click</a>' },
      links: [
        { id: "ln-2", url: "javascript:alert(4)", title: "Not a link", app: null, external_id: null },
        { id: "ln-3", url: "data:text/html,<b>x</b>", title: "Not a link either", app: null, external_id: null },
      ],
    }),
    task("showcase-3", key(57), {
      title: "A text note with lines",
      body: { type: "text", content: "First line\nSecond line <b>stays as typed</b>\n\nhttps://example.com/after-a-blank" },
      due: day(5),
    }),
    task("showcase-md", key(55), {
      title: "A Markdown note with dated lines",
      body: {
        type: "text",
        content:
          "- 2024-12-31 - Sent the **renewal** form\n- 2024-12-30 - Called, waiting on a quote\n\n## Details\nOrder via [the portal](https://example.com/portal), then:\n1. Upload the `PDF`\n2. Confirm\n\n> Quoted from the email\n\n<script>alert(1)</script> stays text.",
      },
    }),
    task("showcase-4", key(56), {
      title: "Finished example",
      status: "completed",
      completed_at: today,
      my_day: { committed_day: today, committed_order: "2024-12-31T00:00:00.0000000Z", postponed_day: null },
    }),
    // Theme pictures and smart-list themes, which only Export All Tasks reads:
    // GET theme-images/<id> serves the first's bytes and answers 404 for the
    // second, so an export shows both a picture with its bytes and one without.
    ...[SHOWCASE_PICTURE, "0123456789abcdef0123456789abcdef"].map((id): FeedChange => ({
      kind: "theme_image", id, seq: ++seq, deleted: false,
      data: { content_type: "image/jpeg", size: SHOWCASE_PICTURE_BYTES.length, width: 4, height: 3, brightness: 0.5, created_at: `${day(-3)}T15:04:05.000Z` },
    })),
    {
      kind: "app_settings", id: "showcase-settings", seq: ++seq, deleted: false,
      data: {
        smart_lists: {
          my_day: { color: "dark_teal", image_id: SHOWCASE_PICTURE, image_style: null },
          important: null, planned: null, all: null, completed: null,
        },
      },
    },
  ];
}

/** The showcase's theme picture: its id (a content hash's form) and made-up bytes. */
const SHOWCASE_PICTURE = "fedcba9876543210fedcba9876543210";
const SHOWCASE_PICTURE_BYTES = Buffer.from("not really a jpeg, made-up bytes for the dev server");

/**
 * Completed tasks older than the active scope: the server finds them
 * (/search, /tasks/{sid}), the feed doesn't carry them. Made-up text only.
 */
function oldTasks(today: string): FeedChange[] {
  const day = (offset: number) => new Date(Date.parse(today) - offset * DAY_MS).toISOString().slice(0, 10);
  const old = (n: number, over: Partial<FeedTask> & { title: string }): FeedChange => ({
    kind: "task", id: `old-${n}`, seq: 2_000_000 + n, deleted: false, field_clock: {},
    data: {
      list_id: "showcase-list", status: "completed", importance: "normal", categories: [], start: null, due: null,
      reminder: { on: false, at: null }, completed_at: `${day(120 + n)}T15:00:00Z`, recurrence: null,
      created_at: `${day(200 + n)}T15:00:00Z`, modified_at: `${day(120 + n)}T15:00:00Z`, order: `${day(120 + n)}T15:00:00.0000000Z`,
      my_day: { committed_day: null, committed_order: null, postponed_day: null },
      subresources_complete: true, steps: [], links: [], attachments: [], source: null, body: null, ...over,
    },
  });
  return [
    old(1, {
      title: "Renew the example license",
      body: { type: "text", content: "Renewed last spring. Details at https://example.com/licenses." },
      steps: [{ id: "old-st-1", title: "Send the form", checked: true, checked_at: null, created_at: `${day(200)}T15:00:00Z`, order: null }],
    }),
    old(2, { title: "Example offsite budget review", due: day(150) }),
    old(3, { title: "<b>Old</b> <img src=x onerror=alert(1)> example title", importance: "high" }),
    old(4, { title: "Archive the example notes", links: [{ id: "old-ln", url: "https://example.com/notes", title: "Notes", app: null, external_id: null }] }),
  ];
}

type TaskChange = Extract<FeedChange, { kind: "task"; deleted: false }>;
type Mutation = {
  id?: unknown;
  op?: unknown;
  sid?: unknown;
  fields?: Record<string, unknown>;
  position?: { before?: string; after?: string; top?: true; bottom?: true };
};
type Result = { id: unknown; status: "applied"; sid: string } | { id: unknown; status: "rejected"; error: string };

/** The BFF's limit (MUTATIONS_MAX_BYTES in workers/web/src/bff/api.ts). */
const MUTATIONS_MAX_BYTES = 256 * 1024;
/** The BFF's upload checks (UPLOAD_MAX_BYTES, UPLOAD_SID in workers/web/src/bff/api.ts). */
const UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
const UPLOAD_SID = /^[0-9A-Za-z-]{1,64}$/;
const FAKE_OPS = [
  "task.create", "task.update", "task.delete", "task.move", "task.reorder", "myday.add", "myday.remove", "myday.reorder",
  "step.create", "step.update", "step.delete", "step.reorder", "attachment.delete",
];
const TASK_FIELDS = ["title", "body", "status", "completed_at", "importance", "due", "start", "reminder", "categories", "recurrence"];

/**
 * One mutation against the "server's" tasks: the new task data, null for a
 * delete, or the reason it is rejected. A simplified copy of the server's ops
 * (packages/core/sync/mutations.ts): no field clocks, no Graph rules beyond
 * completion's date. A reorder gives the task (or step) a key between its new
 * neighbours (SYNC-API 5.2): a task among its list's tasks, a My Day task
 * among today's committed My Day tasks, which is the only kind it accepts
 * (the server's task_not_on_my_day and reference_not_on_my_day). The list
 * and group ops go to applySidebarMutation; attachment.delete takes the file
 * off the task holding it; the others the web client doesn't send yet
 * (links) are rejected.
 */
function applyMutation(
  m: Mutation,
  find: (sid: string) => TaskChange | undefined,
  findStep: (sid: string) => TaskChange | undefined,
  findAttachment: (sid: string) => TaskChange | undefined,
  all: () => TaskChange[],
  today: string,
  now: string,
): { sid: string; data: FeedTask | null } | string {
  if (typeof m.op !== "string" || !FAKE_OPS.includes(m.op)) return "unknown_op";
  if (typeof m.sid !== "string" || m.sid === "") return "missing_sid";
  const sid = m.sid;
  const f = m.fields ?? {};
  const pick = (names: string[]) => Object.fromEntries(Object.entries(f).filter(([k]) => names.includes(k)));
  // Completing without a date gets the owner's today, as the server stamps it (SYNC-API section 6).
  const completion = (data: FeedTask): FeedTask =>
    data.status === "completed" ? { ...data, completed_at: data.completed_at ?? today } : { ...data, completed_at: null };

  if (m.op === "task.create") {
    if (find(sid)) return "sid_exists";
    if (typeof f.list_id !== "string" || typeof f.title !== "string") return "invalid_field:list_id";
    return {
      sid,
      data: completion({
        list_id: f.list_id, title: f.title, status: "notStarted", body: null, importance: "normal", categories: [],
        due: null, start: null, reminder: { on: false, at: null }, completed_at: null, recurrence: null,
        created_at: now, modified_at: now, order: orderBetween(null, null, new Date()),
        my_day: { committed_day: null, committed_order: null, postponed_day: null },
        subresources_complete: true, steps: [], links: [], attachments: [], source: null,
        ...(pick(TASK_FIELDS) as Partial<FeedTask>),
      }),
    };
  }
  if (m.op === "attachment.delete") {
    const owner = findAttachment(sid);
    if (!owner) return "not_found";
    return { sid: owner.id, data: { ...owner.data, attachments: owner.data.attachments.filter((a) => a.id !== sid), modified_at: now } };
  }
  if (m.op.startsWith("step.")) {
    const owner = m.op === "step.create" ? find(typeof f.task_id === "string" ? f.task_id : "") : findStep(sid);
    if (!owner) return "not_found";
    let steps = [...owner.data.steps];
    if (m.op === "step.create") {
      steps.push({ id: sid, title: typeof f.title === "string" ? f.title : "", checked: f.checked === true, checked_at: null, created_at: now, order: null });
    } else if (m.op === "step.update") {
      steps = steps.map((s) => (s.id === sid ? { ...s, ...(pick(["title", "checked"]) as Partial<typeof s>) } : s));
    } else if (m.op === "step.delete") {
      steps = steps.filter((s) => s.id !== sid);
    } else if (m.op === "step.reorder") {
      // Put the step where `position` says in the shown order, then number
      // every step in that order, latest first, as To Do's OrderDateTime does.
      const shown = orderedSteps(steps);
      const moved = shown.find((s) => s.id === sid)!;
      const rest = shown.filter((s) => s.id !== sid);
      const p = m.position ?? {};
      const ref = p.before ?? p.after;
      let at = p.top ? 0 : p.bottom ? rest.length : rest.findIndex((s) => s.id === ref);
      if (at === -1) return "unknown_position";
      if (p.after) at++;
      rest.splice(at, 0, moved);
      const base = Date.now();
      steps = rest.map((s, i) => ({ ...s, order: new Date(base - i * 1000).toISOString() }));
    } else {
      return "unknown_op";
    }
    return { sid: owner.id, data: { ...owner.data, steps, modified_at: now } };
  }
  const task = find(sid);
  if (!task) return "not_found";
  const data = task.data;
  switch (m.op) {
    case "task.update":
      return { sid, data: completion({ ...data, ...(pick(TASK_FIELDS) as Partial<FeedTask>), modified_at: now }) };
    case "task.delete":
      return { sid, data: null };
    case "task.move":
      if (typeof f.list_id !== "string") return "invalid_field:list_id";
      return { sid, data: { ...data, list_id: f.list_id, modified_at: now } };
    case "myday.add":
      return { sid, data: { ...data, my_day: { ...data.my_day, committed_day: today, committed_order: orderBetween(null, null, new Date()) }, modified_at: now } };
    case "myday.remove":
      return { sid, data: { ...data, my_day: { ...data.my_day, committed_day: null, committed_order: null }, modified_at: now } };
    case "task.reorder":
    case "myday.reorder": {
      const myDay = m.op === "myday.reorder";
      const key = (t: FeedTask) => (myDay ? t.my_day.committed_order : t.order);
      if (myDay && data.my_day.committed_day !== today) return "task_not_on_my_day";
      // The other tasks in the container, nearest the top first.
      const rest = all()
        .filter((c) => c.id !== sid && (myDay ? c.data.my_day.committed_day === today : c.data.list_id === data.list_id))
        .sort((a, b) => compareKeysDesc(key(a.data), key(b.data)));
      const p = m.position ?? {};
      const ref = p.before ?? p.after;
      let at = p.top ? 0 : p.bottom ? rest.length : rest.findIndex((c) => c.id === ref);
      if (at === -1) return myDay ? "reference_not_on_my_day" : "reference_not_sibling";
      if (p.after) at++;
      const order = orderBetween(at > 0 ? key(rest[at - 1]!.data) : null, at < rest.length ? key(rest[at]!.data) : null, new Date());
      const next = myDay ? { ...data, my_day: { ...data.my_day, committed_order: order } } : { ...data, order };
      return { sid, data: { ...next, modified_at: now } };
    }
  }
  return "unknown_op";
}

type ListChange = Extract<FeedChange, { kind: "list"; deleted: false }>;
type GroupChange = Extract<FeedChange, { kind: "list_group"; deleted: false }>;
type SidebarChange = ListChange | GroupChange;
const SIDEBAR_OPS = [
  "list.create", "list.update", "list.delete", "list.reorder",
  "list_group.create", "list_group.update", "list_group.reorder", "list_group.delete",
];

/**
 * One list or group op against the "server's" sidebar: the changes to append
 * to the feed (new states and deletions, a deleted list's tasks included), or
 * the reason it is rejected. A simplified copy of SYNC-API 5.2 and 10.4: a
 * later sort_key is nearer the top, a reorder places the entry among its
 * siblings (top-level lists and groups, or one group's lists) by giving it a
 * key between its new neighbours, a new list goes to the end and a new group
 * to the top unless a position says otherwise. No field clocks; of
 * list.update's fields only name and group_id are applied.
 */
function applySidebarMutation(m: Mutation, everything: FeedChange[]): FeedChange[] | string {
  const sid = typeof m.sid === "string" ? m.sid : "";
  if (sid === "") return "missing_sid";
  const f = m.fields ?? {};
  const lists = () => everything.filter((c): c is ListChange => c.kind === "list" && !c.deleted);
  const groups = () => everything.filter((c): c is GroupChange => c.kind === "list_group" && !c.deleted);
  const list = lists().find((l) => l.id === sid);
  const group = groups().find((g) => g.id === sid);
  const ms = (key: string | null) => (key === null ? null : Date.parse(key));
  // The entries sharing a container with `groupId` (null: top level), nearest the top first.
  const siblings = (groupId: string | null): SidebarChange[] => {
    const inside = lists().filter((l) => l.data.wellknown !== "defaultList" && l.data.sync !== "reference" && l.data.group_id === groupId);
    const all: SidebarChange[] = groupId === null ? [...inside, ...groups()] : inside;
    return all.filter((e) => e.id !== sid).sort((a, b) => (ms(b.data.sort_key) ?? 0) - (ms(a.data.sort_key) ?? 0));
  };
  // A sort key for a drop at `position` among `rest`: between its new neighbours.
  const keyAt = (rest: SidebarChange[], p: Mutation["position"] = {}): string | null => {
    const keys = rest.map((e) => ms(e.data.sort_key) ?? 0);
    const ref = p.before ?? p.after;
    let at = p.top ? 0 : p.bottom ? rest.length : rest.findIndex((e) => e.id === ref);
    if (at === -1) return null;
    if (p.after) at++;
    const above = at > 0 ? keys[at - 1]! : (keys[0] ?? Date.now()) + 60_000;
    const below = at < keys.length ? keys[at]! : (keys[keys.length - 1] ?? Date.now()) - 60_000;
    return new Date(Math.round((above + below) / 2)).toISOString();
  };
  const listChange = (l: ListChange, data: Partial<FeedList>): ListChange => ({ ...l, data: { ...l.data, ...data } });

  switch (m.op) {
    case "list.create": {
      if (list || group) return "sid_exists";
      if (typeof f.name !== "string" || f.name.trim() === "") return "invalid_field:name";
      const key = keyAt(siblings(null), { bottom: true })!;
      return [{
        kind: "list", id: sid, seq: 0, deleted: false,
        data: {
          name: f.name, sync: "todo", wellknown: null, is_owner: true, is_shared: false, group_id: null,
          sort_key: key, theme: { color: null, background: null }, image_id: null, image_style: null,
        },
      }];
    }
    case "list.update": {
      if (!list) return "not_found";
      const data: Partial<FeedList> = {};
      if ("name" in f) {
        if (typeof f.name !== "string" || f.name.trim() === "") return "invalid_field:name";
        if (list.data.wellknown === "defaultList") return "default_list";
        data.name = f.name;
      }
      if ("group_id" in f) {
        if (list.data.wellknown === "defaultList") return "default_list";
        if (f.group_id !== null && !groups().some((g) => g.id === f.group_id)) return "unknown_list_group";
        data.group_id = f.group_id as string | null;
        // A moved list gets a new key at its new container's top; a reorder places it.
        data.sort_key = keyAt(siblings(data.group_id), { top: true });
      }
      return [listChange(list, data)];
    }
    case "list.delete": {
      if (!list) return "not_found";
      if (list.data.wellknown === "defaultList") return "default_list";
      const tasks = everything.filter((c) => c.kind === "task" && !c.deleted && c.data.list_id === sid);
      return [...tasks.map((t): FeedChange => ({ kind: "task", id: t.id, seq: 0, deleted: true })), { kind: "list", id: sid, seq: 0, deleted: true }];
    }
    case "list.reorder": {
      if (!list) return "not_found";
      if (list.data.wellknown === "defaultList") return "default_list";
      const key = keyAt(siblings(list.data.group_id), m.position);
      return key === null ? "reference_not_sibling" : [listChange(list, { sort_key: key })];
    }
    case "list_group.create": {
      if (list || group) return "sid_exists";
      if (typeof f.name !== "string" || f.name.trim() === "") return "invalid_field:name";
      const key = keyAt(siblings(null), m.position ?? { top: true });
      if (key === null) return "reference_not_sibling";
      return [{ kind: "list_group", id: sid, seq: 0, deleted: false, data: { name: f.name, sort_key: key } }];
    }
    case "list_group.update": {
      if (!group) return "not_found";
      if (typeof f.name !== "string" || f.name.trim() === "") return "invalid_field:name";
      return [{ ...group, data: { ...group.data, name: f.name } }];
    }
    case "list_group.reorder": {
      if (!group) return "not_found";
      const key = keyAt(siblings(null), m.position);
      return key === null ? "reference_not_sibling" : [{ ...group, data: { ...group.data, sort_key: key } }];
    }
    case "list_group.delete": {
      if (!group) return "not_found";
      // The group's lists move out to the top level and stay.
      const members = lists().filter((l) => l.data.group_id === sid);
      return [...members.map((l) => listChange(l, { group_id: null })), { kind: "list_group", id: sid, seq: 0, deleted: true }];
    }
  }
  return "unknown_op";
}

function envCount(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number, not ${JSON.stringify(raw)}`);
  return n;
}

export function fakeBff(): Plugin {
  const total = envCount("POTEM_FAKE_TOTAL", 2400);
  const open = Math.min(envCount("POTEM_FAKE_OPEN", 545), total);
  // One feed per day, so My Day and Planned follow the real date.
  let cached: { today: string; feed: FeedChange[]; everything: FeedChange[] } | null = null;
  const feed = (): FeedChange[] => {
    const today = todayIn(TIMEZONE, new Date());
    if (cached?.today !== today) {
      // The active scope: open tasks and tasks completed in the last 30 days.
      const since = new Date(Date.parse(today) - 30 * DAY_MS).toISOString().slice(0, 10);
      const all = generateFeed({ totalTasks: total, openTasks: open, lists: LISTS, seed: SEED, today });
      let n = 0;
      for (const c of all) if (c.kind === "list" && !c.deleted) c.data.theme = { color: THEMES[n++ % THEMES.length]!, background: null };
      all.push(...showcase(today));
      const active = all.filter(
        (c) => c.kind !== "task" || c.deleted || c.data.status !== "completed" || (c.data.completed_at !== null && c.data.completed_at >= since),
      );
      cached = { today, feed: active, everything: [...all, ...oldTasks(today)] };
    }
    return cached.feed;
  };
  // Every task the "server" holds: the feed's, the completed ones it left out, and the old ones.
  const everyTask = (): Array<Extract<FeedChange, { kind: "task" }>> => {
    feed();
    return cached!.everything.filter((c): c is Extract<FeedChange, { kind: "task" }> => c.kind === "task" && !c.deleted);
  };

  const adapter = createFakeAdapter(() =>
    (feed(), cached!.everything)
      .filter((c): c is Extract<FeedChange, { kind: "list" }> => c.kind === "list" && !c.deleted)
      .map((l) => ({ sid: l.id, name: l.data.name ?? "" })),
  );

  /** The adapter routes: GET adapters, GET/PUT adapters/<id>/settings, POST adapters/<id>/actions/<action>. */
  async function adapterRoute(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    const method = req.method ?? "GET";
    let body: unknown;
    if (method !== "GET") {
      // The BFF's own check, so a page that forgets the header fails here too.
      if (req.headers["x-potem"] !== "1") return (send(res, 403, { error: "forbidden" }), true);
      const chunks: Buffer[] = [];
      for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        body = text === "" ? undefined : JSON.parse(text);
      } catch {
        return (send(res, 400, { error: "bad_json" }), true);
      }
    }
    const answer = adapter.handle(method, path, body);
    if (answer === null) return false;
    send(res, answer.status, answer.body);
    return true;
  }

  let seq = 3_000_000;
  /**
   * POST /bff/api/sync/mutations. Each applied edit appends the task's new
   * state (or its deletion) to the feed and replaces it among every task the
   * "server" holds. The returned cursor is the feed position of the first
   * appended change, so a pull from it, or from any earlier cursor, shows the
   * edits. The real server returns the cursor after the batch; the page pulls
   * from its own cursor either way.
   */
  function mutate(batch: { mutations?: Mutation[] }): { cursor: string; results: Result[] } {
    const changes = feed();
    const cursor = String(changes.length);
    const everything = cached!.everything;
    const today = cached!.today;
    const isTask = (c: FeedChange): c is TaskChange => c.kind === "task" && !c.deleted;
    const find = (sid: string) => everything.find((c): c is TaskChange => isTask(c) && c.id === sid);
    const findStep = (sid: string) => everything.find((c): c is TaskChange => isTask(c) && c.data.steps.some((s) => s.id === sid));
    const findAttachment = (sid: string) =>
      everything.find((c): c is TaskChange => isTask(c) && c.data.attachments.some((a) => a.id === sid));
    const results: Result[] = [];
    const all = () => everything.filter(isTask);
    const ops = Array.isArray(batch.mutations) ? batch.mutations : [];
    console.log(`[fake-bff] mutations: ${ops.map((m) => `${String(m.op)} ${String(m.sid).slice(0, 8)} ${JSON.stringify(m.position ?? m.fields ?? {})}`).join("; ")}`);
    for (const m of ops) {
      if (typeof m.op === "string" && SIDEBAR_OPS.includes(m.op)) {
        const out = applySidebarMutation(m, everything);
        if (typeof out === "string") {
          results.push({ id: m.id, status: "rejected", error: out });
          continue;
        }
        for (const c of out) {
          const change = { ...c, seq: ++seq } as FeedChange;
          const at = everything.findIndex((e) => e.kind === c.kind && e.id === c.id);
          if (c.deleted) {
            if (at !== -1) everything.splice(at, 1);
          } else if (at === -1) everything.push(change);
          else everything[at] = change;
          changes.push(change);
        }
        results.push({ id: m.id, status: "applied", sid: m.sid as string });
        continue;
      }
      const out = applyMutation(m, find, findStep, findAttachment, all, today, new Date().toISOString());
      if (typeof out === "string") {
        results.push({ id: m.id, status: "rejected", error: out });
        continue;
      }
      const at = everything.findIndex((c) => isTask(c) && c.id === out.sid);
      if (out.data === null) {
        everything.splice(at, 1);
        changes.push({ kind: "task", id: out.sid, seq: ++seq, deleted: true });
      } else {
        const change: TaskChange = { kind: "task", id: out.sid, seq: ++seq, deleted: false, field_clock: {}, data: out.data };
        if (at === -1) everything.push(change);
        else everything[at] = change;
        changes.push(change);
      }
      results.push({ id: m.id, status: "applied", sid: typeof m.sid === "string" ? m.sid : out.sid });
    }
    return { cursor, results };
  }

  /** The request body as JSON, or the status that refuses it. */
  async function readBatch(req: IncomingMessage): Promise<unknown> {
    let total = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req as AsyncIterable<Buffer>) {
      total += chunk.length;
      if (total > MUTATIONS_MAX_BYTES) return 413;
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return 400;
    }
  }

  async function postMutations(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // The BFF's checks, so a page that forgets a header fails here too. Origin
    // isn't checked: the dev server's origin varies.
    if (req.headers["x-potem"] !== "1") return send(res, 403, { error: "forbidden" });
    const media = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (media !== "application/json") return send(res, 415, { error: "unsupported_media_type" });
    const batch = await readBatch(req);
    if (batch === 413) return send(res, 413, { error: "body_too_large", max: MUTATIONS_MAX_BYTES });
    if (batch === 400 || typeof batch !== "object" || batch === null) return send(res, 400, { error: "bad_json" });
    return send(res, 200, mutate(batch as { mutations?: Mutation[] }));
  }

  /** Upload sids already applied, so a repeat answers duplicate. */
  const uploaded = new Set<string>();
  /** Uploaded bytes and type by sid, for GET /bff/api/attachments/<sid>. */
  const files = new Map<string, { type: string; bytes: Buffer }>();
  /** The status the next upload answers instead of being applied (fail-next-upload). */
  let failNextUpload: number | null = null;

  async function postUpload(req: IncomingMessage, res: ServerResponse, params: URLSearchParams): Promise<void> {
    // The BFF's checks, in its order. Origin isn't checked: the dev server's origin varies.
    if (req.headers["x-potem"] !== "1") return send(res, 403, { error: "forbidden" });
    const keys = [...params.keys()];
    const taskId = params.get("task_id") ?? "";
    const sid = params.get("sid") ?? "";
    const name = params.get("name") ?? "";
    const nameChars = [...name].length;
    if (keys.length !== 3 || !UPLOAD_SID.test(taskId) || !UPLOAD_SID.test(sid) || nameChars < 1 || nameChars > 255) {
      return send(res, 400, { error: "bad_request" });
    }
    const length = req.headers["content-length"];
    if (length === undefined) return send(res, 411, { error: "length_required" });
    if (!/^\d{1,16}$/.test(length)) return send(res, 400, { error: "bad_request" });
    if (Number(length) > UPLOAD_MAX_BYTES) return send(res, 413, { error: "too_large", max: UPLOAD_MAX_BYTES });
    const chunks: Buffer[] = [];
    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const size = bytes.length;
    if (size === 0) return send(res, 400, { error: "bad_request", detail: "body" });

    const changes = feed();
    const cursor = String(changes.length);
    console.log(`[fake-bff] upload: ${sid} to ${taskId.slice(0, 8)}, ${size} bytes${failNextUpload !== null ? `, answered ${failNextUpload}` : ""}`);
    if (failNextUpload !== null) {
      const status = failNextUpload;
      failNextUpload = null;
      return send(res, status, { error: "fake_failure", retry: true });
    }
    if (uploaded.has(sid)) return send(res, 200, { status: "duplicate", sid, cursor });
    const everything = cached!.everything;
    const at = everything.findIndex((c) => c.kind === "task" && !c.deleted && c.id === taskId);
    if (at === -1) return send(res, 404, { error: "unknown_task" });
    const task = everything[at] as TaskChange;
    const contentType = (req.headers["content-type"] ?? "").trim() || "application/octet-stream";
    const attachment = { id: sid, name, size, content_type: contentType };
    files.set(sid, { type: contentType, bytes });
    const change: TaskChange = {
      ...task,
      seq: ++seq,
      data: { ...task.data, attachments: [...task.data.attachments, attachment], modified_at: new Date().toISOString() },
    };
    everything[at] = change;
    changes.push(change);
    uploaded.add(sid);
    return send(res, 200, { status: "applied", sid, cursor });
  }

  function send(res: ServerResponse, status: number, body?: unknown): void {
    res.statusCode = status;
    res.setHeader("cache-control", "no-store");
    if (body === undefined) {
      res.end();
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(body));
  }

  function handle(req: IncomingMessage, res: ServerResponse, next: () => void): void {
    const url = new URL(req.url ?? "/", "http://localhost");
    const route = `${req.method} ${url.pathname}`;
    switch (route) {
      case "GET /bff/session": {
        const now = Math.floor(Date.now() / 1000);
        return send(res, 200, {
          signed_in: true,
          expires_at: now + 12 * 3600,
          idle_minutes: 60,
          refresh_at: now + 3540,
          now,
          data_key: DATA_KEY,
        });
      }
      case "POST /bff/session/refresh":
      case "POST /auth/logout":
        return send(res, 204);
      case "GET /auth/login":
        res.statusCode = 302;
        res.setHeader("location", "/");
        res.setHeader("cache-control", "no-store");
        res.end();
        return;
      case "GET /bff/api/sync/info":
        return send(res, 200, {
          server_id: "dev",
          cursor: "0",
          account: { name: "Dev Owner", email_hint: "d…@example.com" },
          version: "dev",
          capabilities: CAPABILITIES,
          link_rules_rev: null,
          timezone: TIMEZONE,
          // A problem, so the dev page shows the problem bar.
          adapters: [{ id: "ninety", name: "Ninety.io", icon: "ninety", state: "active", synced_fields: ["title", "due"], problem: "token_refused" }],
        });
      case "POST /bff/api/sync/mutations":
        postMutations(req, res).catch(next);
        return;
      case "POST /bff/dev/fail-next-upload": {
        if (req.headers["x-potem"] !== "1") return send(res, 403, { error: "forbidden" });
        const status = Number(url.searchParams.get("status") ?? "503");
        if (!Number.isInteger(status) || status < 400 || status > 599) return send(res, 400, { error: "bad_request" });
        failNextUpload = status;
        return send(res, 204);
      }
      case "POST /bff/api/attachments":
        postUpload(req, res, url.searchParams).catch(next);
        return;
      case "GET /bff/api/sync/changes": {
        const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get("limit") ?? 500) | 0));
        // scope=all (the export) gets every row the "server" holds, the old
        // completed tasks included; the page's own pulls use the active feed.
        const rows = url.searchParams.get("scope") === "all" ? (feed(), [...cached!.everything]) : feed();
        return send(res, 200, pageOf(rows, url.searchParams.get("cursor"), limit));
      }
    }
    if (req.method === "GET" && url.pathname === "/bff/api/search") {
      // Every word a case-folded substring of the title, like the server's prefix match, 50 at most.
      const words = (url.searchParams.get("q") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      if (words.length === 0 || words.join(" ").length > 256) return send(res, 400, { error: "bad_query" });
      const hits = everyTask().filter((t) => words.every((w) => t.data.title.toLowerCase().includes(w))).slice(0, 50);
      return send(res, 200, { results: hits });
    }
    const file = req.method === "GET" ? /^\/bff\/api\/attachments\/([0-9A-Za-z-]{1,64})$/.exec(url.pathname) : null;
    if (file) {
      // Like the BFF: an uploaded file's own type for a raster image or PDF, always as a download.
      const hit = files.get(file[1]);
      if (!hit) return send(res, 404, { error: "not_found" });
      const media = hit.type.split(";")[0].trim().toLowerCase();
      const keep = /^(image\/(png|jpeg|gif|webp|avif)|application\/pdf)$/.test(media);
      res.writeHead(200, {
        "content-type": keep ? hit.type : "application/octet-stream",
        "content-disposition": "attachment",
        "content-length": String(hit.bytes.length),
        "x-content-type-options": "nosniff",
      });
      res.end(hit.bytes);
      return;
    }
    if (req.method === "GET" && url.pathname.startsWith("/bff/api/theme-images/")) {
      if (url.pathname !== `/bff/api/theme-images/${SHOWCASE_PICTURE}`) return send(res, 404, { error: "not_found" });
      res.writeHead(200, { "content-type": "image/jpeg", "content-length": String(SHOWCASE_PICTURE_BYTES.length) });
      res.end(SHOWCASE_PICTURE_BYTES);
      return;
    }
    const one = req.method === "GET" ? /^\/bff\/api\/tasks\/([A-Za-z0-9_-]{1,128})$/.exec(url.pathname) : null;
    if (one) {
      const hit = everyTask().find((t) => t.id === one[1]);
      return hit ? send(res, 200, hit) : send(res, 404, { error: "not_found" });
    }
    if (url.pathname.startsWith("/bff/api/adapters")) {
      adapterRoute(req, res, url.pathname.slice("/bff/api/".length))
        .then((handled) => {
          if (!handled) send(res, 404, { error: "not_found" });
        })
        .catch(() => send(res, 500, { error: "fake_bff_failed" }));
      return;
    }
    if (url.pathname.startsWith("/bff/") || url.pathname.startsWith("/auth/")) {
      return send(res, 404, { error: "not_found" });
    }
    next();
  }

  // The fake BFF has no push socket. A WebSocket upgrade never reaches the
  // middlewares, and Vite leaves one it doesn't own hanging, so /bff/socket
  // is refused at once: the page's push client backs off (up to 30 s between
  // tries) and the page stays on the 30 s poll.
  function refuseSocket(req: IncomingMessage, socket: Duplex): void {
    if (new URL(req.url ?? "/", "http://localhost").pathname !== "/bff/socket") return;
    socket.end("HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
  }

  return {
    name: "potem-fake-bff",
    apply: "serve",
    configureServer(server) {
      server.httpServer?.on("upgrade", refuseSocket);
      server.middlewares.use(handle);
    },
    // The dev server can't run under the page CSP (Vite injects inline script
    // and style), so the CSP check runs against a build: `vite preview`.
    configurePreviewServer(server) {
      server.httpServer.on("upgrade", refuseSocket);
      server.middlewares.use((req, res, next) => {
        res.setHeader("content-security-policy", pageCsp(req.headers.host));
        next();
      });
      server.middlewares.use(handle);
    },
  };
}
