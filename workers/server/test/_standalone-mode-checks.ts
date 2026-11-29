// Standalone mode through the sync API (applyBatch + syncExecutor + the ops), run on
// both hosts' SQLite through IndexCore with fetch replaced by one that throws:
// a standalone index must never call Microsoft. `make` builds an IndexCore over the
// storage named by `key` with the given vars; the same key re-creates the core
// over the same storage, a new key starts empty. Returns named facts.
import { IndexCore } from "@potem/core/index/index-core";
import type { FeedChange, FeedList, FeedListGroup, FeedTask } from "@potem/core/index/feed-types";
import { GraphClient } from "@potem/core/graph/client";
import { opsContext } from "@potem/core/ops/context";
import type { AppEnv, IndexBackend } from "@potem/core/ports";
import { syncExecutor } from "@potem/core/sync/executor";
import { applyBatch, type MutationResult } from "@potem/core/sync/mutations";
import { storeOf } from "./_mutation-checks";
import { SCOPES, storeTokens } from "@potem/core/auth/microsoft";
import { ReauthRequiredError } from "@potem/core/auth/reauth";
import { sweepBlobs } from "@potem/core/blobs";
import { attachmentBySid } from "@potem/core/api/attachments";
import { uploadAttachment } from "@potem/core/api/uploads";
import { memoryBlobs } from "../test-node/_memory-blobs";

type Make = (key: string, vars: Record<string, string>) => Promise<{ core: IndexCore; env: AppEnv }>;

// Sync ids: 32 lowercase hex characters (the form the index mints). The apps
// send 36-character dashed UUIDs; the attachment checks use that form.
const sid = (n: number) => n.toString(16).padStart(32, "0");

function noNetwork(): { calls: string[]; restore: () => void } {
  const calls: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    calls.push(String(input instanceof Request ? input.url : input));
    throw new Error("standalone mode must not call fetch");
  }) as typeof fetch;
  return { calls, restore: () => void (globalThis.fetch = real) };
}

async function ctxFor(core: IndexCore, env: AppEnv) {
  const index = core as unknown as IndexBackend;
  const refuse = async (): Promise<string> => {
    throw new Error("no Microsoft tokens in standalone mode");
  };
  return opsContext({
    env,
    graph: new GraphClient({ getAccessToken: refuse, forceRefresh: refuse }),
    index,
    substrate: () => Promise.reject(new Error("no Substrate in standalone mode")),
    accessToken: refuse,
    source: (await core.syncSource()).stored,
  });
}

function feed(core: IndexCore): FeedChange[] {
  const r = core.syncChanges({ cursor: null, limit: 1000, scope: "all" });
  if (!r.ok) throw new Error(r.error);
  return r.page.changes;
}
const live = <T>(core: IndexCore, kind: FeedChange["kind"], id: string): T | undefined => {
  const c = feed(core).find((x) => x.kind === kind && x.id === id);
  return c && !c.deleted ? ((c as { data: unknown }).data as T) : undefined;
};
// A pull from the start carries no deletion records: a deleted entity is absent.
const gone = (core: IndexCore, kind: FeedChange["kind"], id: string) =>
  !feed(core).some((x) => x.kind === kind && x.id === id && !x.deleted);
const sidsOf = (core: IndexCore, kind: FeedChange["kind"]) =>
  feed(core).filter((x) => x.kind === kind && !x.deleted).map((x) => x.id);

// One label per mutation that didn't apply, so a failure names it.
const notApplied = (results: MutationResult[]) =>
  results.filter((r) => r.status !== "applied").map((r) => `${r.id}:${r.status}:${"error" in r ? r.error : ""}`);

export async function runStandaloneModeChecks(make: Make): Promise<Record<string, boolean | string>> {
  const out: Record<string, boolean | string> = {};
  const at = () => new Date(Date.now() - 1_000).toISOString();

  // ---- every op in OPS ------------------------------------------------------
  {
    const { core, env } = await make("every-op", { SYNC_SOURCE: "standalone" });
    const net = noNetwork();
    try {
      const ctx = await ctxFor(core, env);
      const store = storeOf(core);
      const [L1, L2, G1, T1, T2, S1, K1, T0] = [1, 2, 3, 4, 5, 6, 7, 8].map(sid);
      // What the API has no create for: a task holding an attachment, and a
      // theme image, both made directly so the batch can delete them.
      const seedList = sid(9);
      const A0 = sid(10);
      const IMG = sid(11);
      const L3 = sid(12);
      await core.applyStandalone({ op: "list.create", sid: seedList, name: "Seed" });
      await core.applyStandalone({ op: "task.create", sid: T0, list: seedList, fields: { title: "Seed task" }, order: new Date().toISOString(), now_ms: Date.now() });
      await core.applyStandalone({ op: "attachment.create", sid: A0, task: T0, name: "notes.txt", size: 3, content_type: "text/plain" });
      core.putThemeImage({ image_id: IMG, content_type: "image/png", size: 10, width: 1, height: 1, brightness: null });

      // The one app_settings entity has a sid of its own, in the feed.
      const settings = feed(core).find((c) => c.kind === "app_settings")!.id;
      let n = 0;
      const m = (op: string, s: string, fields?: Record<string, unknown>, position?: unknown) => ({
        id: `m-${++n}`, at: at(), op, sid: s, ...(fields ? { fields } : {}), ...(position ? { position } : {}),
      });
      // MAX_BATCH is 25, so the deletes go in a second batch.
      const first = await applyBatch(store, syncExecutor(ctx), {
        mutations: [
          m("list.create", L1, { name: "Errands" }),
          m("list.create", L2, { name: "Later" }),
          m("list_group.create", G1, { name: "Home" }),
          m("list.update", L1, { name: "Errands today", theme: { color: "blue" }, group_id: G1 }),
          m("list.reorder", L2, undefined, { top: true }),
          m("list_group.update", G1, { name: "Home stuff" }),
          m("list_group.reorder", G1, undefined, { bottom: true }),
          // A list made here has an order, so it can be a reference at once.
          m("list.create", L3, { name: "Someday" }),
          m("list.reorder", L2, undefined, { before: L3 }),
          m("task.create", T1, { list_id: L1, title: "Buy stamps", due: "2026-12-01", importance: "high" }),
          m("task.create", T2, { list_id: L1, title: "Post letter" }),
          m("task.update", T1, { title: "Buy stamps and envelopes", status: "inProgress" }),
          m("task.reorder", T1, undefined, { after: T2 }),
          m("task.move", T2, { list_id: L2 }),
          m("myday.add", T1),
          m("myday.reorder", T1, undefined, { top: true }),
          m("myday.remove", T1, { postponed_day: "2026-12-01" }),
          m("step.create", S1, { task_id: T1, title: "Find wallet" }),
          m("step.update", S1, { checked: true }),
          m("step.reorder", S1, undefined, { top: true }),
          m("link.create", K1, { task_id: T1, url: "https://example.com/stamps", title: "Stamps" }),
          m("link.update", K1, { title: "Stamp shop" }),
          m("settings.update", settings, { my_day: { color: "teal" } }),
        ],
      }, "p");
      const t1 = live<FeedTask>(core, "task", T1);
      const t2 = live<FeedTask>(core, "task", T2);
      const l1 = live<FeedList>(core, "list", L1);
      const l2 = live<FeedList>(core, "list", L2);
      const l3 = live<FeedList>(core, "list", L3);
      const g1 = live<FeedListGroup>(core, "list_group", G1);
      // One entry per fact, so a failure names the fact. Later sort_key is
      // nearer the top of the sidebar.
      const firstChecks: Record<string, boolean> = {
        "list.update renames": l1?.name === "Errands today",
        "list.update sets the theme": l1?.theme.color === "blue",
        "list.update groups the list": l1?.group_id === G1,
        "list_group.update renames": g1?.name === "Home stuff",
        "list.create gives a new list an order": l3?.sort_key != null,
        "list.reorder before a new list puts the list above it": (l2?.sort_key ?? "") > (l3?.sort_key ?? "~"),
        "list_group.reorder bottom puts the group below the top-level lists":
          (g1?.sort_key ?? "~") < (l2?.sort_key ?? "") && (g1?.sort_key ?? "~") < (l3?.sort_key ?? ""),
        "task.update sets title, status and due":
          t1?.title === "Buy stamps and envelopes" && t1.status === "inProgress" && t1.due === "2026-12-01",
        "myday.remove clears the day and postpones": t1?.my_day.committed_day === null && t1?.my_day.postponed_day === "2026-12-01",
        "step ops create, check and order a step": t1?.steps.length === 1 && t1.steps[0].checked && t1.steps[0].order !== null,
        "link ops create and rename a link": t1?.links.length === 1 && t1.links[0].title === "Stamp shop",
        "task.move moves the task": t2?.list_id === L2,
        "task.reorder after puts the task below": (t1?.order ?? "") < (t2?.order ?? ""),
      };
      for (const [fact, ok] of Object.entries(firstChecks)) {
        out[`every op: ${fact}`] = ok || `${fact}: l1 ${JSON.stringify(l1)} l2 ${JSON.stringify(l2)} l3 ${JSON.stringify(l3)} g1 ${JSON.stringify(g1)} t1 ${JSON.stringify(t1)} t2 ${JSON.stringify(t2)}`;
      }

      const second = await applyBatch(store, syncExecutor(ctx), {
        mutations: [
          m("link.delete", K1),
          m("step.delete", S1),
          m("attachment.delete", A0),
          m("theme_image.delete", IMG),
          m("task.delete", T1),
          m("list_group.delete", G1),
          m("list.delete", L2),
        ],
      }, "p");
      const secondChecks = {
        task: gone(core, "task", T1),
        moved: gone(core, "task", T2),
        list: gone(core, "list", L2),
        group: gone(core, "list_group", G1),
        attachment: live<FeedTask>(core, "task", T0)?.attachments.length === 0,
        ungrouped: live<FeedList>(core, "list", L1)?.group_id === null,
      };
      const secondFeed = Object.values(secondChecks).every(Boolean) || JSON.stringify(secondChecks);

      const failures = [...notApplied(first.results), ...notApplied(second.results)];
      out["every op in OPS applies with no network call"] =
        failures.length === 0 && net.calls.length === 0 && secondFeed === true
          ? true
          : `not applied: [${failures.join(", ")}] fetch: ${net.calls.length} second feed: ${secondFeed}`;
    } finally {
      net.restore();
    }
  }

  // ---- sid_in_use -------------------------------------------------------------
  {
    const { core, env } = await make("sid-in-use", { SYNC_SOURCE: "standalone" });
    const net = noNetwork();
    try {
      const ctx = await ctxFor(core, env);
      const [L, T] = [21, 22].map(sid);
      const first = await applyBatch(storeOf(core), syncExecutor(ctx), {
        mutations: [
          { id: "s-1", at: at(), op: "list.create", sid: L, fields: { name: "Errands" } },
          { id: "s-2", at: at(), op: "task.create", sid: T, fields: { list_id: L, title: "Original" } },
        ],
      }, "p");
      // The executor itself, for a create naming a taken sid: the standalone op
      // refuses it and writes nothing.
      const direct = await syncExecutor(ctx)({
        op: "task.create", sid: T, graphId: null, fields: { list_id: L, title: "Intruder" }, ids: { [L]: L },
      });
      // Through applyBatch, a create whose sid already names a live task is
      // answered without reaching the executor (the create already ran).
      const again = await applyBatch(storeOf(core), syncExecutor(ctx), {
        mutations: [{ id: "s-3", at: at(), op: "task.create", sid: T, fields: { list_id: L, title: "Intruder" } }],
      }, "p");
      const titles = feed(core).flatMap((c) => (c.kind === "task" && !c.deleted ? [(c as { data: FeedTask }).data.title] : []));
      const ok =
        notApplied(first.results).length === 0 &&
        !direct.ok && direct.error === "sid_in_use" && direct.rejected === true &&
        again.results[0].status !== "failed" &&
        titles.length === 1 && titles[0] === "Original" && net.calls.length === 0;
      out["sid_in_use in standalone mode"] = ok || `direct: ${JSON.stringify(direct)} again: ${JSON.stringify(again.results)} titles: ${titles}`;
    } finally {
      net.restore();
    }
  }

  // ---- Graph-keyed rows -------------------------------------------------------
  {
    const { core, env } = await make("graph-keyed", {});
    await core.syncSource();
    core.upsertList({ id: "AQMkExampleGraphList1", displayName: "Inbox" } as never);
    core.upsertList({ id: "AQMkExampleGraphList2", displayName: "Archive" } as never);
    core.upsertTask(
      { id: "AQMkExampleGraphTask1", title: "Renew passport", status: "notStarted", lastModifiedDateTime: "2026-11-20T10:00:00Z" } as never,
      "AQMkExampleGraphList1",
    );
    await IndexCore.__setSyncSourceForTest(core, "standalone");
    const net = noNetwork();
    try {
      const ctx = await ctxFor(core, env);
      const [taskSid] = sidsOf(core, "task");
      const listSids = feed(core).filter((c) => c.kind === "list" && !c.deleted);
      const archive = listSids.find((c) => (c as { data: FeedList }).data.name === "Archive")!.id;
      const S = sid(31);
      const r = await applyBatch(storeOf(core), syncExecutor(ctx), {
        mutations: [
          { id: "g-1", at: at(), op: "task.update", sid: taskSid, fields: { title: "Renew passport online" } },
          { id: "g-2", at: at(), op: "task.move", sid: taskSid, fields: { list_id: archive } },
          { id: "g-3", at: at(), op: "step.create", sid: S, fields: { task_id: taskSid, title: "Find photo" } },
          { id: "g-4", at: at(), op: "myday.add", sid: taskSid },
        ],
      }, "p");
      const t = live<FeedTask>(core, "task", taskSid);
      const ok =
        (await core.syncSource()).stored === "standalone" &&
        notApplied(r.results).length === 0 && net.calls.length === 0 &&
        t?.title === "Renew passport online" && t.list_id === archive &&
        t.steps.length === 1 && t.steps[0].id === S && t.my_day.committed_day !== null;
      out["standalone ops act on Graph-keyed rows"] = ok || `results: ${JSON.stringify(r.results)} fetch: ${net.calls.length} task: ${JSON.stringify(t)}`;
    } finally {
      net.restore();
    }
  }

  // ---- attachments in the blob store ------------------------------------------
  {
    const { core, env } = await make("attachments", { SYNC_SOURCE: "standalone" });
    const blobs = memoryBlobs();
    env.BLOBS = blobs.store;
    const app = { ...env, ownerIndex: () => core as unknown as IndexBackend } as AppEnv;
    const net = noNetwork();
    try {
      const [L, T] = [40, 41].map(sid);
      const A = "3f2b8c1e-9d4a-4e7b-8a61-0c5d2e9f7a13";
      await core.applyStandalone({ op: "list.create", sid: L, name: "Files" });
      await core.applyStandalone({ op: "task.create", sid: T, list: L, fields: { title: "Hold files" }, order: new Date().toISOString(), now_ms: Date.now() });
      const bytes = new TextEncoder().encode("standalone attachment bytes \u00e9");
      const up = (s: string, body: Uint8Array = bytes, task = T) =>
        uploadAttachment(
          new Request(`https://example.com/api/v1/attachments?task_id=${task}&sid=${s}&name=notes.txt`, {
            method: "POST", body, headers: { "content-type": "text/plain", "content-length": String(body.byteLength) },
          }),
          app, undefined,
        );
      const r = await up(A);
      const body = (await r.json()) as { status?: string; sid?: string };
      const down = await attachmentBySid(A, app);
      const got = new Uint8Array(await down.arrayBuffer());
      const task = live<FeedTask>(core, "task", T);
      const same = got.byteLength === bytes.byteLength && got.every((b, i) => b === bytes[i]);
      const again = await up(A);
      const clash = await up(A, bytes, sid(99));
      out["upload then download returns the same bytes"] =
        (r.status === 200 && body.status === "applied" && down.status === 200 && same &&
          down.headers.get("content-type") === "text/plain" &&
          task?.attachments.length === 1 && task.attachments[0].id === A &&
          blobs.objects.has(`attachments/${A}`) && again.status === 200 && clash.status === 404 &&
          net.calls.length === 0) ||
        `up ${r.status} ${JSON.stringify(body)} down ${down.status} same ${same} attachments ${JSON.stringify(task?.attachments)} again ${again.status} clash ${clash.status} fetch ${net.calls.length}`;

      // A blob store that fails leaves no row behind.
      const B = "7a1c4d52-0b3e-4f68-9c21-5e8d6a0b3f47";
      const real = blobs.store.put;
      blobs.store.put = async () => { throw new Error("disk full"); };
      const failed = await up(B);
      const failedBody = (await failed.json()) as { error?: string };
      const nothingYet = live<FeedTask>(core, "task", T)?.attachments.length === 1 && !blobs.objects.has(`attachments/${B}`);
      // The store recovers; the same sid retried must succeed.
      blobs.store.put = real;
      const retried = await up(B);
      const retriedBody = (await retried.json()) as { status?: string };
      out["a failed blob put leaves nothing, and the same sid retries"] =
        (failed.status === 502 && failedBody.error === "blob_store_failed" && nothingYet &&
          retried.status === 200 && retriedBody.status === "applied" &&
          live<FeedTask>(core, "task", T)?.attachments.length === 2 && blobs.objects.has(`attachments/${B}`)) ||
        `status ${failed.status} ${JSON.stringify(failedBody)} nothingYet ${nothingYet} retry ${retried.status} ${JSON.stringify(retriedBody)}`;

      // The daily sweep keeps the bytes of a row that exists (they are the only
      // copy) and deletes bytes with no row. memoryBlobs dates every object
      // 1970, so both are past the sweep's grace period.
      const orphan = `attachments/${sid(77)}`;
      await blobs.store.put(orphan, new Uint8Array([9]));
      const swept = await sweepBlobs(blobs.store, core as unknown as IndexBackend);
      out["the blob sweep keeps a standalone attachment's bytes"] =
        (swept === 1 && blobs.objects.has(`attachments/${A}`) && !blobs.objects.has(orphan)) ||
        `swept ${swept} kept ${blobs.objects.has(`attachments/${A}`)} orphan kept ${blobs.objects.has(orphan)}`;

      // A row whose bytes are gone answers 404 attachment_bytes_missing.
      blobs.objects.delete(`attachments/${A}`);
      const missing = await attachmentBySid(A, app);
      const missingBody = (await missing.json()) as { error?: string };
      out["a missing blob answers attachment_bytes_missing"] =
        (missing.status === 404 && missingBody.error === "attachment_bytes_missing") || `${missing.status} ${JSON.stringify(missingBody)}`;
    } finally {
      net.restore();
    }
  }

  {
    const { core, env } = await make("no-blobs", { SYNC_SOURCE: "standalone" });
    env.BLOBS = undefined;
    const app = { ...env, ownerIndex: () => core as unknown as IndexBackend } as AppEnv;
    const net = noNetwork();
    try {
      const [L, T, A] = [50, 51, 52].map(sid);
      await core.applyStandalone({ op: "list.create", sid: L, name: "Files" });
      await core.applyStandalone({ op: "task.create", sid: T, list: L, fields: { title: "No store" }, order: new Date().toISOString(), now_ms: Date.now() });
      await core.applyStandalone({ op: "attachment.create", sid: A, task: T, name: "n.txt", size: 1, content_type: "text/plain" });
      const bytes = new Uint8Array([1, 2, 3]);
      const up = await uploadAttachment(
        new Request(`https://example.com/api/v1/attachments?task_id=${T}&sid=${sid(53)}&name=a.txt`, {
          method: "POST", body: bytes, headers: { "content-type": "text/plain", "content-length": "3" },
        }),
        app, undefined,
      );
      const upBody = (await up.json()) as { error?: string };
      const down = await attachmentBySid(A, app);
      const downBody = (await down.json()) as { error?: string };
      const c = (await core.syncInfo()).capabilities;
      out["without BLOBS attachments are unavailable"] =
        (up.status === 501 && upBody.error === "attachments_unavailable" &&
          down.status === 501 && downBody.error === "attachments_unavailable" &&
          !c.attachment_upload && !c.attachment_download && !c.attachment_cache && !c.theme_images &&
          live<FeedTask>(core, "task", T)?.attachments.length === 1 && net.calls.length === 0) ||
        `up ${up.status} ${JSON.stringify(upBody)} down ${down.status} ${JSON.stringify(downBody)} caps ${JSON.stringify(c)}`;
    } finally {
      net.restore();
    }
  }

  // ---- the default list -------------------------------------------------------
  {
    const { core, env } = await make("default-list", { SYNC_SOURCE: "standalone" });
    await core.syncSource();
    // A second core over the same storage decides nothing new.
    const again = await make("default-list", { SYNC_SOURCE: "standalone" });
    await again.core.syncSource();
    const lists = feed(core).filter((c) => c.kind === "list" && !c.deleted) as Array<{ id: string; data: FeedList }>;
    const defaults = lists.filter((l) => l.data.wellknown === "defaultList");
    const D = defaults[0]?.id;
    const row = D ? await core.getList(D) : null;
    out["a fresh standalone index has exactly one default list"] =
      (lists.length === 1 && defaults.length === 1 && defaults[0].data.name === "Tasks" && defaults[0].data.sort_key === null) ||
      JSON.stringify(lists);
    out["the default list is keyed by its sid"] = (row?.list_id === D && D !== undefined) || `${D} ${JSON.stringify(row)}`;

    const net = noNetwork();
    try {
      const ctx = await ctxFor(core, env);
      const G = sid(60);
      const T = sid(61);
      const r = await applyBatch(storeOf(core), syncExecutor(ctx), {
        mutations: [
          { id: "d-1", at: at(), op: "list_group.create", sid: G, fields: { name: "Home" } },
          { id: "d-2", at: at(), op: "list.update", sid: D, fields: { group_id: G } },
          { id: "d-3", at: at(), op: "list.delete", sid: D },
          { id: "d-4", at: at(), op: "task.create", sid: T, fields: { list_id: D, title: "Call the bank" } },
        ],
      }, "p");
      const [, grouped, deleted, created] = r.results;
      out["the default list refuses a group and a delete"] =
        (grouped.status !== "applied" && deleted.status !== "applied" && created.status === "applied" &&
          live<FeedList>(core, "list", D)?.group_id === null && live<FeedTask>(core, "task", T)?.list_id === D &&
          net.calls.length === 0) ||
        JSON.stringify(r.results);
    } finally {
      net.restore();
    }
  }
  {
    const { core } = await make("graph-fresh", {});
    await core.syncSource();
    out["a fresh Graph index gets no default list"] = sidsOf(core, "list").length === 0 || JSON.stringify(sidsOf(core, "list"));
  }

  // ---- capabilities -----------------------------------------------------------
  {
    const { core } = await make("capabilities", { SYNC_SOURCE: "standalone" });
    const c = (await core.syncInfo()).capabilities;
    out["capabilities in standalone mode"] =
      (c.source === "standalone" && c.my_day && c.my_day_due_today && c.step_order && c.sub_resources &&
        c.list_appearance && c.list_appearance_write &&
        c.attachment_upload && c.attachment_download && c.attachment_cache && c.theme_images) || JSON.stringify(c);
  }

  // ---- the Microsoft machinery is off ------------------------------------------
  {
    const { core, env } = await make("machinery-off", { SYNC_SOURCE: "standalone" });
    await core.syncSource();
    // Tokens in the store give a Graph-mode alarm every reason to sync.
    await storeTokens(env, { access_token: "a", refresh_token: "r", expires_at: Date.now() + 3_600_000, scope: SCOPES, obtained_at: Date.now() });
    const net = noNetwork();
    try {
      await core.alarm();
      await core.ensureSyncing();
      await core.resync();
      const n = await core.onChangeNotification([{ subscriptionId: "SUB1", clientState: "x" }]);
      const l = await core.onLifecycleEvent([{ subscriptionId: "SUB1", clientState: "x", lifecycleEvent: "missed" }]);
      out["alarm makes no network call in standalone mode"] =
        (net.calls.length === 0 && n.accepted === 0 && l.missed === 0) || `fetch: ${net.calls.join(",")} ${JSON.stringify([n, l])}`;
    } finally {
      net.restore();
    }
    const refused: string[] = [];
    for (const [name, call] of [
      ["getAccessToken", () => core.getAccessToken()],
      ["refreshToken", () => core.refreshToken()],
      ["forceRefresh", () => core.forceRefresh()],
      ["getSubstrateAccessToken", () => core.getSubstrateAccessToken()],
      ["forceSubstrateRefresh", () => core.forceSubstrateRefresh()],
    ] as const) {
      try {
        await call();
        refused.push(`${name} returned`);
      } catch (e) {
        if (!(e instanceof ReauthRequiredError) || e.reason !== "unavailable_in_standalone_mode") refused.push(`${name}: ${String(e)}`);
      }
    }
    out["token methods throw unavailable_in_standalone_mode"] = refused.length === 0 || refused.join("; ");

    // resetIdentity wipes the index; in standalone mode that is the only copy.
    const L = sid(70);
    await core.applyStandalone({ op: "list.create", sid: L, name: "Keep" });
    let reset: string;
    try {
      await core.resetIdentity();
      reset = "returned";
    } catch (e) {
      reset = String(e);
    }
    out["resetIdentity refuses in standalone mode and keeps the data"] =
      (reset.includes("identity_reset_refused") && live<FeedList>(core, "list", L)?.name === "Keep") || reset;
  }

  return out;
}
