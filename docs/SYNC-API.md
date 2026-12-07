# Client sync API — design

Status: **approved 2026-11-23.** Building in the order of section 12; each build step is its own PR.

This server becomes the back end for a native macOS and iOS app that keeps a local
SQLite copy of every list and task and syncs with the server. The design has five
parts:

- **Pull**: `GET /api/v1/sync/changes?cursor=…` returns every entity that changed
  since the cursor, deletions included.
- **Push**: `POST /api/v1/sync/mutations` takes a batch of edits. Each edit has an ID
  the app generates, so a retry is safe.
- **Notify**: each open app holds a WebSocket to the `TodoIndex` Durable Object. On
  any change to the mirror the server sends `{"type":"changed","cursor":"…"}`, and the
  app pulls.
- **Change log**: a new migration adds one compacted change log. SQLite triggers write
  to it, so every writer is covered: Graph delta, webhooks, MCP tools, and the app.
- **Stable IDs**: the app never sees a Graph ID. Each entity has a server-side UUID
  that survives cross-list moves (Graph changes the task ID on a move) and becomes
  the primary key once Graph is turned off.

During the transition the server writes every app edit through to Graph, exactly as
the MCP tools do, so Microsoft To Do and the new app work side by side. After
Microsoft's shutdown a single setting switches the server to being the source of
truth. This document designs both modes and scopes the build to write-through only.

## Contents

1. [What the mirror holds today, and what the app needs](#1-what-the-mirror-holds-today-and-what-the-app-needs)
2. [Stable IDs](#2-stable-ids)
3. [Change log, cursor, and deletion records](#3-change-log-cursor-and-deletion-records)
4. [Pulling changes](#4-pulling-changes)
5. [Sending edits](#5-sending-edits)
6. [Conflicts: newest edit per field wins](#6-conflicts-newest-edit-per-field-wins)
7. [Push over WebSocket](#7-push-over-websocket)
8. [Auth for apps](#8-auth-for-apps)
9. [Shared routing with the n8n HTTP API (ROADMAP §1)](#9-shared-routing-with-the-n8n-http-api-roadmap-1)
10. [After Graph: the gap list](#10-after-graph-the-gap-list)
11. [What stays unchanged](#11-what-stays-unchanged)
12. [Build order](#12-build-order)
13. [Decisions from review](#13-decisions-from-review)
14. [Multiple accounts](#14-multiple-accounts)
15. [Sign-in providers beyond Microsoft](#15-sign-in-providers-beyond-microsoft)
16. [Running without Cloudflare](#16-running-without-cloudflare)
17. [Sharing with other users](#17-sharing-with-other-users)
18. [Revisions from the Fable review](#18-revisions-from-the-fable-review-2026-11-23)

---

## 1. What the mirror holds today, and what the app needs

The `TodoIndex` mirror was built to answer MCP queries, not to be a full replica. These
gaps have to close before an app can be built on it. Each fix is in the build order
(section 12).

| Data | Mirror today | App needs | Fix |
|---|---|---|---|
| Task body | `body_plain` only: HTML stripped (`taskToRow` → `stripHtml`) | The body as stored, with its content type | Add `body_content` and `body_type` to `TASK_COLUMNS`. Delta already carries `body`. |
| Checklist items (steps) | Cache behind `ENABLE_CHECKLIST_CACHE` (default off; on in this deployment). **Open tasks only**, by design. Order not stored. | Every task's steps, including completed tasks, with order | Extend the scan to completed tasks and reference lists, and store `order_datetime` per step (section 1.1). |
| Linked resources | Not stored | Stored | New `linked_resources` table, filled by the same per-task scan. |
| Attachments | `has_attachments` flag only | Metadata (name, size, type) per attachment. Bytes are fetched on demand. | New `attachments` table, filled by the same scan when `has_attachments = 1`. |
| My Day fields | Filled by a budgeted Substrate scan plus a targeted refresh on each webhook | Same | No change. |
| Lists not in active use | Classified `reference` or `excluded` for the MCP tools; only `no_sync` and `flaggedEmails` changed sync | One per-list setting that the app shows and can change | The list's class is its sync setting (section 1.2). |
| List groups, sidebar order | Not stored; Graph doesn't expose them | Stored | Section 10.4. |

### 1.1 One per-task sub-resource scan

Graph `$delta` carries no expansions, so steps, linked resources and attachments are
never free: each task costs at least one extra GET. Today's checklist scan
(`#runChecklistScanBatch`) already has the right shape: a `checklist_synced_at` marker,
nulled whenever the task rides delta, drained by a budgeted scan on calm cycles.

The proposal generalizes that scan instead of adding two more:

- Rename the marker's meaning to "sub-resources synced at". Keep the column name.
- One `GET …/tasks/{id}?$expand=checklistItems,linkedResources` per task fills both
  tables. When `has_attachments = 1`, add one `GET …/tasks/{id}/attachments`. (Graph
  silently ignores `$expand=attachments`; see CLAUDE.md.)
- Step order needs one Substrate `listSubtasks` call per task. Do it only for tasks
  whose Graph checklist is non-empty. Order is null until a step is first dragged, so
  most of these calls return nulls; that is accepted for the app, because showing
  steps in the wrong order is visible.
- Scope: every task in a mirrored list, open or completed, reference lists included.
  Open tasks drain first, newest change first; completed tasks follow. This reverses
  the checklist cache's current rule that completed tasks are deliberately excluded
  (CLAUDE.md). That rule fit a cache for follow-up queries; it doesn't fit a store
  that becomes the only copy once Graph is gone, so the old steps, links and
  attachment details are filled in now, while Graph can still supply them.
- **Gating.** The scan runs when the sync API is enabled, whatever
  `ENABLE_CHECKLIST_CACHE` says: an app can't work with steps missing. Fetching steps,
  links and attachments uses Graph alone. Only step **order** needs Substrate (the
  Exchange Online scope behind `ENABLE_MY_DAY`); a deployment without it syncs steps
  in creation order with `order: null`, the same fallback `list_checklist_items` uses
  today.

**First-sync cost.** Using the numbers in the decisions note (512 open, about 1,971
completed as of 2026-10), the backfill is roughly 2,500 task GETs plus the steps and
attachments calls. At today's default of 8 tasks per cycle that takes days. The
build adds a one-time backfill mode that raises the per-cycle budget until the
`NULL` set is empty, then drops back. The server reports backfill progress in
`/sync/changes` (`backfill: {remaining, failing}`) so the app can show it. A task whose
fetch fails 3 times in a row (any answer but 404, which the next delta removal resolves)
is no longer retried and moves from `remaining` to `failing`. It is retried, and counts
as `remaining` again, when it changes (it rides `$delta`) or its cached sub-resources are
discarded.

The MCP tools keep working the whole time; they read the same tables.

### 1.2 One sync setting per list

Decided 2026-11-24 (David): the list classification the MCP tools already use is also
the list's sync setting. There is one setting per list, not a classification plus a
separate sync policy.

| Setting | Sync behaviour |
|---|---|
| `todo` (default) | Mirrored at full speed, with a Graph subscription, so edits arrive by webhook and reach the app by push. |
| `reference` | Mirrored after every `todo` list in each cycle, with no Graph subscription: changes arrive on the sync timer. The sub-resource scan (section 1.1) covers its open tasks only. For lookup and collection lists, not active to-dos. |
| `excluded` | Not mirrored and never in the feed. The list stays in `list_lists` and its tasks stay readable live from Graph. |

A list nothing classifies (`unclassified` in `list_lists`) syncs as `todo`. Nothing
depends on `reference` existing: if it is dropped later, the setting is `todo` or
`excluded`.

**Where the setting comes from**, first hit wins (`classifyList`, `packages/core/config/classifier.ts`):

1. An ID pin in `config:lists.overrides`. `set_list_config` and the app's
   `list.update` both write here, so a pin is the normal way to set a list. A list
   made with `list.create` or `create_list` is pinned `todo`, so a name that matches
   an `excluded` pattern can't drop it from the mirror.
2. The legacy arrays, by Graph list ID or `wellknownListName`: `no_sync` means
   `excluded`, `archive` means `reference`. Setting a list through `list.update` drops
   its ID from both.
3. `flaggedEmails` with no pin: `excluded`, or `reference` when `sync_flagged_emails`
   is on.
4. Name patterns, in order. `list_lists` pins pattern matches by ID, so a rename
   doesn't change the setting; it doesn't pin a list that step 2 or 3 decides.

**In the feed**, each list carries `"sync": "todo" | "reference"` (section 4.2). The
server stores the setting on the list's row (migration v11), so a changed setting logs
the list again and every client gets the new value. An excluded list is never sent:

- On an incremental pull, a list that became `excluded` arrives as a deletion record,
  and so does each of its tasks, because the server drops them from the mirror. The
  app keeps nothing from an excluded list.
- When a list is switched back on, it arrives again under the same `id`, and its tasks
  return as the next sync cycles baseline the list, under their old `id`s.

**Changing it from the app**: `list.update` with `{"sync": "excluded"}` (or `todo`,
`reference`), alone or with `name` (section 5.2). The server applies it before the
mutation returns, so the response cursor already covers the deletion records. A
setting is not sent to Microsoft To Do. The `sync` field has a field clock like any
other (section 6), stamped whenever the setting changes, whether from the app,
`set_list_config` or an edit to `config:lists`. A queued `list.update` older than
that change comes back with `sync` in `superseded_fields`.

**Writing into an excluded list**: the sync API refuses `task.*`, `myday.*`,
`step.*` and `link.*` mutations that touch an excluded list (the task's list, or
`fields.list_id`) with `rejected` / `list_excluded`. List mutations on the excluded
list itself still run, so the app can rename it, delete it or switch it back on.
A `step.*` or `link.*` edit that names only the step or link, sent after the list
was excluded, comes back `rejected` / `deleted` instead: the server no longer knows
which task the step or link belonged to. Both errors mean the same to the app: drop
the edit and pull.
An MCP write tool can still create or move a task into an excluded list in Microsoft
To Do; the server keeps no copy of it.

**How a change is applied**: `config:lists` has one writer, the index
(`IndexCore.updateListsConfig`). It applies the change to the newest config it knows,
writes it to KV and applies it to the mirror at once. KV can serve the old value for
up to 60 s after a write, so for 90 s the sync cycle uses the config the index last
wrote instead of what it reads from KV. A list whose setting changes is synced first
in a cycle that starts at once, so a list switched back on is baselined without
waiting for the timer.

**Listing excluded lists**, since the feed doesn't carry them:

```
GET /api/v1/lists/excluded
→ { "lists": [ { "id": "0190…", "name": "GRAVEYARD", "wellknown": null } ] }
```

`id` is the list's sid, for `list.update`.

**MCP tools.** `list_lists` reports `type` on every list, and `set_list_config` writes
the same setting (`overrides`). `overrides` is merged key by key: the lists it names
get the new setting, `null` removes a pin, and pins it doesn't name stay as they are.
Cross-list queries (`query_tasks`, `get_pending_across_lists`, `search_tasks`) keep
today's behaviour: they cover every mirrored list, `reference` included, and
`exclude_types` filters by setting. An excluded list isn't mirrored, so the
cache-backed queries don't see it. When a read's list filter (`lists`, `types`,
`type` or `list`) names an excluded list, the result carries
`not_mirrored: [{ "list_id", "display_name" }]` and a one-line note, so an empty
result isn't mistaken for an empty list. `list_tasks` on an excluded list reads it
live from Graph (`source: "graph"`) and pages it through `next_cursor` as usual.
`list_my_day_tasks` names every excluded list the same way, since any of them can
hold My Day tasks it can't show. `list_lists` adds pins only for lists that have none,
so it never replaces a pin set since its own read of the config.

---

## 2. Stable IDs

**Problem.** A Graph task ID encodes its folder. A move between lists — whether from
`move_task` (Substrate re-parent) or from Microsoft To Do itself — produces a **new
ID** for the same task (`substrate-client.ts` `reparentTask`, and the `move_task` tool
returns `previous_task_id`). If the app keyed on Graph IDs, every move would look like
a delete plus a create: open detail views close, and queued edits fail.

**Proposal.** Every list, task, step, linked resource and attachment gets a stable ID
(`sid`), a UUID. The app only ever sees `sid`s. A new `entity_map` table maps each
`sid` to the current Graph ID:

```sql
CREATE TABLE entity_map (
  kind       TEXT NOT NULL,      -- 'list' | 'task' | 'step' | 'link' | 'attachment'
  sid        TEXT NOT NULL,      -- UUID; client-generated for app creates, server-generated otherwise
  graph_id   TEXT,               -- NULL while a create is pending, and always NULL in standalone mode
  created_ms INTEGER NOT NULL,
  PRIMARY KEY (kind, sid)
);
CREATE UNIQUE INDEX entity_map_graph ON entity_map(kind, graph_id) WHERE graph_id IS NOT NULL;
```

- **App creates.** The app generates the `sid` (UUIDv7) when it creates the entity,
  offline or not. The server stores that `sid`. **The app never has to remap an
  ID** — when the Graph write succeeds the server fills in `graph_id`. This answers
  "how does an offline-created task get matched to its Graph ID": the app doesn't
  need to know the Graph ID exists.
- **Everything else** (Graph delta, webhooks, MCP tools) gets a server-minted `sid`
  the first time its Graph ID is seen.
- **Moves through this server** (`move_task`, an app move) re-point the map row from
  the old Graph ID to the new one *before* the mirror rows are re-keyed, so the `sid`
  carries on.
- **Moves made in Microsoft To Do** keep their ID, because the mirror switches to
  Graph **immutable** task IDs (decided 2026-11-23 after the spike and review; the
  migration is in section 18.2). The `createdDateTime`-plus-title matcher is dropped.
  `entity_map` stays: app creates, the copy-and-delete move fallback and standalone mode
  still need a server ID that isn't Graph's.

The MCP tools keep using Graph IDs, now in immutable form. A plain ID from an older
conversation is translated once at the tool boundary (section 18.2).

---

## 3. Change log, cursor, and deletion records

### 3.1 Schema: migration v4

`modified_at` from Graph isn't a usable cursor. Substrate fields (My Day, order) change
without it, MCP write-throughs land before delta does, and the server's own clock is
the only one that orders changes from every source. The proposal is a compacted change
log with a server-assigned, strictly increasing sequence number:

```sql
-- One row per entity, ever. A change deletes the entity's row and inserts it again,
-- so the row moves to a new, higher seq. AUTOINCREMENT guarantees seq is never reused,
-- even after the highest row is deleted.
CREATE TABLE sync_log (
  seq     INTEGER PRIMARY KEY AUTOINCREMENT,
  kind    TEXT NOT NULL,
  sid     TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,   -- 1 = deletion record ("tombstone")
  list_sid TEXT,                         -- the list it belongs to; for sharing (section 17.3)
  at_ms   INTEGER NOT NULL,
  UNIQUE (kind, sid)
);
-- Plus: entity_map (section 2), field_clock (section 6), applied_mutations (section 5),
-- linked_resources, attachments, and the new task/step columns from section 1.
```

Why one compacted log rather than a `seq` column on each table plus a separate
tombstone table:

- **Pagination is safe without snapshots.** An entity that changes while a client is
  paging moves to a higher `seq`, so the client sees it later in the same walk. It can
  be seen twice; it can't be missed.
- **Deletion records are the same row**, with `deleted = 1`. Retention is one
  `DELETE … WHERE deleted = 1 AND at_ms < ?`.
- **No change to `TASK_COLUMNS` or the delta UPSERT** for the bookkeeping. The entity
  tables stay as they are, apart from the new data columns in section 1.

The cursor sent to clients is `"<epoch>.<seq>"`. `epoch` is a random ID stored in DO
storage and replaced only when every client must start over: an identity reset
(`resetIdentity`), or a restore of the database. A client whose cursor carries a
different epoch gets `410 cursor_reset` and does a full sync.

### 3.2 Triggers write the log, so every writer is covered

The change log is written by SQLite triggers on `tasks`, `lists`, `checklist_items`,
`linked_resources` and `attachments` — not by each code path. That covers the delta
apply, webhook refreshes, the My Day and checklist scans, every MCP write-through,
`resync`, and any writer added later. For `tasks`:

```sql
-- Mint a sid for a Graph ID seen for the first time (delta, MCP tools).
CREATE TRIGGER tasks_map_ai AFTER INSERT ON tasks BEGIN
  INSERT OR IGNORE INTO entity_map (kind, sid, graph_id, created_ms)
    VALUES ('task', <uuid expression>, new.task_id, <now>);
END;
CREATE TRIGGER tasks_log_ai AFTER INSERT ON tasks BEGIN
  INSERT OR REPLACE INTO sync_log (kind, sid, deleted, at_ms)
    SELECT 'task', sid, 0, <now> FROM entity_map WHERE kind = 'task' AND graph_id = new.task_id;
END;
-- Fires only when a synced column actually changed, so a delta re-apply of an
-- identical task, or a checklist_synced_at marker write, logs nothing.
CREATE TRIGGER tasks_log_au AFTER UPDATE ON tasks
  WHEN old.title IS NOT new.title OR old.status IS NOT new.status OR … BEGIN
  INSERT OR REPLACE INTO sync_log … ;
END;
CREATE TRIGGER tasks_log_ad AFTER DELETE ON tasks BEGIN
  INSERT OR REPLACE INTO sync_log (kind, sid, deleted, at_ms)
    SELECT 'task', sid, 1, <now> FROM entity_map WHERE kind = 'task' AND graph_id = old.task_id;
END;
```

The `WHEN` clause is generated from the column list in code, so it can't drift from
`TASK_COLUMNS`. `INSERT OR REPLACE` deletes the old log row and inserts a new one,
which is what moves the entity to a fresh `seq`.

Two things to confirm in the first build PR, against both hosts' SQLite:

- `AUTOINCREMENT` (which needs the `sqlite_sequence` table) is allowed in Durable
  Object SQLite. `PRAGMA user_version` isn't (see `migrations.ts`), so I'm not
  assuming. The fallback is a one-row counter table, read and bumped by the triggers.
- A UUID expression inside a trigger. SQLite has no UUID function;
  `lower(hex(randomblob(16)))` gives 128 random bits, which is enough for a `sid`. The
  server can format it as a UUID when serving it.

### 3.3 `resync` and the 410 re-baseline stop deleting first

Today `resync()` and the delta-token-expired path (`#purgeResource`) delete a list's
rows, then rebuild them over several sync cycles. With a change feed, that would send
thousands of deletion records and then thousands of re-creations, and the app would
show tasks vanishing for minutes.

The proposal changes both to **mark and sweep**: record a baseline generation, upsert
everything the new baseline returns (unchanged rows log nothing, thanks to the `WHEN`
guard), and when the baseline reaches its `deltaLink`, delete only the rows the
baseline didn't touch. The MCP-visible behavior improves too: no window where a
resynced list looks empty. The `entity_map` rows survive a delete, so a task that
reappears in the baseline keeps its `sid`.

`resetIdentity` still wipes everything. It also replaces the epoch, so clients start
over cleanly.

### 3.4 Retention

Deletion records older than 90 days are pruned on calm cycles. The server keeps the
highest pruned `seq` as `min_cursor`. A client presenting a cursor below it gets
`410 cursor_expired` and does a full sync. With one row per entity, the log's size is
bounded by the number of entities that have ever existed — a few thousand rows here.

### 3.5 Sources that don't come from the mirror

The roster of skipped lists and per-list config (`config:lists` in KV) don't live in
SQLite. If the app needs list aliases or the sync policy, they get a `config` entity
in the log, written by the config loader when a blob is saved. Not needed for the
first version.

---

## 4. Pulling changes

### 4.1 Request

```
GET /api/v1/sync/changes?cursor=<epoch>.<seq>&limit=500&scope=active
Authorization: Bearer <access token>
```

- `scope` selects how much history this device keeps (section 4.5).
- No `cursor` (or `cursor=0`) means a full sync. Deletion records are skipped, because
  the client has nothing to delete.
- `limit` caps entities per page (default 500, max 1000). The server also stops a page
  at about 1 MB of JSON, because task bodies vary in size.

### 4.2 Response

```json
{
  "cursor": "k3v9.18452",
  "has_more": true,
  "changes": [
    { "kind": "list_group", "id": "0190…", "seq": 18000, "deleted": false,
      "data": { "name": "Clients", "sort_key": "2026-11-21T10:00:00.0000000Z" } },
    { "kind": "list", "id": "0190…", "seq": 18001, "deleted": false,
      "data": { "name": "🛒ERRANDS", "sync": "todo", "wellknown": null, "is_owner": true,
                "is_shared": false, "group_id": "0190…",
                "sort_key": "2026-11-20T10:00:00.0000000Z",
                "theme": { "color": "…", "background": "…" }, "image_id": null,
                "image_style": null } },
    { "kind": "task", "id": "0190…", "seq": 18002, "deleted": false,
      "data": {
        "list_id": "0190…", "title": "…", "status": "notStarted",
        "body": { "type": "text", "content": "…" },
        "importance": "normal", "categories": ["…"],
        "due": "2026-11-24", "start": null,
        "reminder": { "on": true, "at": "2026-11-24T14:00:00Z" },
        "completed_at": null, "recurrence": { "…": "Graph patternedRecurrence, as stored" },
        "created_at": "2026-11-20T15:04:05Z", "modified_at": "2026-11-23T21:00:00Z",
        "order": "2026-11-23T21:00:00.0000000Z",
        "my_day": { "committed_day": "2026-11-23", "committed_order": "…", "postponed_day": null },
        "subresources_complete": true,
        "steps": [ { "id": "0190…", "title": "…", "checked": false, "checked_at": null,
                     "created_at": "…", "order": null } ],
        "links": [ { "id": "0190…", "url": "https://…", "title": "…", "app": "…",
                     "external_id": null } ],
        "attachments": [ { "id": "0190…", "name": "invoice.pdf", "size": 48213,
                           "content_type": "application/pdf" } ],
        "source": { "adapter": "ninety", "external_id": "…", "url": "https://…",
                    "name": "Ninety.io",
                    "comments": [ { "author": "…", "at": "2026-11-23T20:00:00Z",
                                    "edited_at": null, "text": "…" } ],
                    "comments_dropped": 0, "body_unreadable": false }
      },
      "field_clock": { "title": 1795470000000, "status": 1795470100000 } },
    { "kind": "task", "id": "0190…", "seq": 18006, "deleted": true }
  ],
  "backfill": { "remaining": 0, "failing": 0 }
}
```

Rules:

- `cursor` is the position to send next time. When `has_more` is `false` the client is
  caught up as of that cursor.
- `data` is the entity's **current** state at read time, not the state at `seq`. The
  client replaces its row.
- Every reference to another entity (`list_id`, `task_id`) is a `sid`.
- Due, start and completion dates go out as bare dates (`YYYY-MM-DD`) in the owner's
  `TIMEZONE`, which is how To Do treats them. `completed_at` is a date, not an instant:
  To Do shows only the day, and a value Graph stores as exact UTC midnight is read as
  that UTC date, anything else as the local date in `TIMEZONE`. The app sends
  `completed_at` back as a bare date too. Instants (reminders, created, modified) go
  out as UTC ISO 8601. `GET /api/v1/sync/info` names that zone as `timezone`
  (section 14.1).
- `my_day.committed_day` and `my_day.postponed_day` are calendar dates as To Do keeps
  them: the first ten characters of the `CommittedDay` and `PostponedDay` values
  Substrate sends, with no time zone conversion. The server writes them as the date
  in `TIMEZONE` (`myday.add` without a date uses today there); a Microsoft To Do app
  writes its device's local date. They compare with a client's "today" when the
  owner's devices run in `TIMEZONE`.
- `subresources_complete: false` means the server hasn't fetched this task's steps,
  links and attachments yet (the per-task scan, section 1.1). The app shows what it has
  and gets the rest in a later pull. Once fetched, it stays `true`: a later change to
  a step, link or attachment arrives as a new row for the task.
- A list's `group_id`, `sort_key` and `theme` describe the Microsoft To Do sidebar
  (section 10.4). They are `null` until the server first reads the sidebar, and always
  `null` on a server whose `capabilities.list_appearance` is `false`. `group_id` is
  the `id` of a `list_group` entity, or `null` for a list outside any group.
- A list's `image_id` is the app's background image for it, a `theme_image` entity's
  `id` or `null`, and `image_style` is how the app shows it (section 4.8). Both are
  kept by this server, not To Do.
- A `list_group` is a sidebar group: `{ name, sort_key }`. A deleted group arrives as
  a deletion record, and its lists arrive with `group_id: null`. The server logs a
  group before the lists a read moves into it, but a later rename moves the group
  after them, so the app must not depend on the order (section 4.3).
- A link's `external_id` is Graph's `externalId`: an ID its creator chose, or `null`.
  The server sets it to the link's `sid` on every link the app creates (section 5.4).
- `source` is `null` unless an adapter owns the task (section 5.7). A task is an
  adapter's only when the server holds its ownership row; a link whose `external_id`
  looks like an adapter's mark gives `null`. `source.adapter` is the adapter's id and
  `source.external_id` the upstream id without the adapter's prefix. `source.url` is
  the URL of the task's link that carries the mark (`<adapter>:<external_id>`), or
  `null` when the task has no such link or its URL isn't `http` or `https`.
  `source.name` is the adapter's display name from `ADAPTERS`, or its id when it is no
  longer configured. `source.comments` are the adapter's comments, oldest first:
  `author`, `at` and `edited_at` (ISO 8601, `edited_at` may be `null`) and `text`,
  plain text the app shows as text, never HTML. `source.comments_dropped` counts the
  older comments the cap left out (section 5.7). `body` is the description only: the
  comments are never in it. `source.body_unreadable` is `true` when Microsoft To Do
  sent a note the server couldn't separate from its comments, or an HTML note (section
  5.7); `body` is then the last description the server could read.
- Attachment bytes aren't in the feed. The app fetches them with
  `GET /api/v1/attachments/{sid}`, which streams them through the server from Graph
  (section 4.6).

### 4.3 Client rules

- Apply each page in one local transaction, and save the cursor in that same
  transaction.
- Don't assume a parent arrives before its children. A task can appear in an earlier
  page than its list, because the list changed later. Local foreign keys must be
  deferred or absent until `has_more` is `false`.
- A deletion record followed later by the same `id` without `deleted` is an undelete.
  This happens when a Microsoft To Do move is matched a cycle late (section 2).
- On `410 cursor_reset` or `410 cursor_expired`, start a full sync. Keep local
  unsent edits and send them after the full sync. An adapter also gets
  `410 cursor_reset` after the owner changes its scope (section 5.7).

### 4.4 Cost of a full sync

About 2,500 tasks, a few thousand steps, and the lists fit in roughly 10 to 15 pages.
Each page is one indexed range scan on `sync_log` plus primary-key lookups. On
Cloudflare it's one Durable Object RPC per page.

### 4.5 Per-device scope

Completed tasks grow without limit, and task bodies sometimes hold semi-confidential
details, so each device chooses how much it keeps. The choice is an app preference,
sent as `scope` on every pull:

| `scope` | Tasks sent | Default on |
|---|---|---|
| `active` | Open tasks, plus tasks completed in the last 30 days | iPhone |
| `all` | Every task | Mac |

Reference lists (section 1.2) follow the same rule: under `active` only their open
tasks arrive. Steps, links and attachment metadata follow their task.

How the filter stays correct:

- The server leaves out of-scope tasks when serving a page. The change log itself is
  shared by every device; there is no per-device state on the server.
- A task that changes is sent with its current state. A task completed 40 days ago
  and reopened today arrives as an open task, because reopening wrote a new `seq`.
- A task that leaves scope only by aging past 30 days produces no change. The app
  prunes those itself, using the same rule, after each pull.
- Changing a device's scope means a full sync.

What an `active` device can still reach without holding everything:

- `GET /api/v1/tasks/{sid}` returns one task with its steps, links and attachment
  metadata, for a search hit or a link to an old task.
- `GET /api/v1/search?q=…` runs the server's existing FTS search over every task. The
  app uses it when a local search finds nothing, or offers it as "search all history".

**Attachment bytes** are downloaded ahead of time only for open tasks, on every
device. Other attachments download when opened. This is app behavior; the server
serves the bytes either way.

**At rest on the device**, the local database must use iOS Data Protection class
`complete` (unreadable while the phone is locked), and signing out deletes it. On the
Mac it relies on FileVault. These are app requirements, listed here because they're
the other half of the scope decision.

### 4.6 Downloading an attachment

```
GET /api/v1/attachments/{sid}
Authorization: Bearer <access token>
```

The server returns the attachment's bytes. `{sid}` is the `id` of an entry in a task's
`attachments` array in the feed. The token must be an `/api/v1` token; an `/mcp` token
gets `401`.

The server keeps a copy of each file attachment's bytes in R2 when the deployment has
a blob store (`capabilities.attachment_cache: true`). The first download fetches the
file from Graph (`/attachments/{id}/$value`), stores it under the attachment's `sid` and
returns it; later downloads come from R2 without a Graph call. The Claude connector's
reads (`get_attachment`, download links) use and fill the same copy. A file uploaded
through this server (section 5.6, or the connector's upload links) is stored at upload
time. A To Do attachment can't be edited
in place, so a `sid` always names the same bytes. When an attachment leaves the mirror
(deleted in any app, or its list excluded), the daily sweep (section 4.9) removes its
copy. Without a blob store the server streams every download from Graph and stores
nothing. A To Do attachment is at most 25 MB.

A successful response carries these headers:

| Header | Value |
| --- | --- |
| `Content-Type` | The attachment's `content_type` from the mirror, or `application/octet-stream` when it has none or it isn't a valid media type. |
| `Content-Length` | Graph's length, when Graph sends one for an uncompressed body. Graph doesn't send one for `$value` today, so the app must not rely on it. |
| `Content-Disposition` | `attachment`, with an ASCII `filename` and the real name in `filename*=UTF-8''…`. Control characters are removed and the name is cut to 255 characters. |
| `Cache-Control` | `private, no-store` |
| `Content-Length` (from R2) | The stored size, on a download served from the blob store. |
| `X-Content-Type-Options` | `nosniff` |

Errors are JSON, like every other `/api/v1` error. `retry: true` means the same request
can succeed later.

| Status | Body | Meaning |
| --- | --- | --- |
| 404 | `{"error":"not_found"}` | The sid is unknown, the attachment was deleted, its list is excluded (section 1.2), or Graph no longer has it. The app drops it on its next pull. |
| 409 | `{"error":"not_a_file"}` | A reference attachment: a link, with no bytes to download. |
| 502 | `{"error":"graph_unavailable","retry":true}` | Graph answered 5xx, or the network failed. |
| 502 | `{"error":"graph_<status>","retry":false}` | Graph refused the request for another reason, such as `graph_403`. |
| 503 | `{"error":"graph_throttled","retry":true}` | Graph throttled the request (429) after the server's one retry. |
| 503 | `{"error":"reauth_required","retry":true}` | The owner must sign in to Microsoft again before the server can reach Graph. |

`GET /api/v1/sync/info` reports `capabilities.attachment_download: true` on servers
that have this route.

### 4.7 Link rules

```
GET /api/v1/link-rules
Authorization: Bearer <access token>
```

The owner's link rules turn text in a task into the task's link: a ticket number in a
title becomes a link to the ticket. The server applies them after every write that
changes a title or body through this server, from a sync mutation or an MCP tool, and
the resulting link reaches the app in the feed like any other. An edit made in
Microsoft To Do itself doesn't run them. This route lets the app also mark matches in
titles and notes as the person types, before that link exists.

```json
{
  "rev": "9f2c4e01a7b3d5e6",
  "rules": [
    {
      "id": "autotask-ticket",
      "pattern": "(T\\d{8}\\.\\d{4}(?:\\.\\d{3})?)",
      "flags": "",
      "fields": "both",
      "url_template": "https://example.autotask.net/…&TicketNumber=$1",
      "display_template": "Ticket $1",
      "application_name": "Autotask"
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `rev` | Changes whenever the returned rules change. `GET /api/v1/sync/info` carries the same value as `link_rules_rev`. |
| `pattern`, `flags` | A JavaScript regular expression, without delimiters. |
| `fields` | Where the rule looks: `title`, `body` (the task's note) or `both`. |
| `url_template`, `display_template` | `$1`, `$2`, … are replaced with the match's capture groups; a group that didn't take part becomes empty. A `display_template` of `null` means the matched text itself. |
| `application_name` | The name the link shows, as in "Open in Autotask". |

The route returns only rules that are enabled and whose `url_template` starts with
`http://` or `https://`. The server's dedupe template (`external_id_template`) isn't
sent; the app has no use for it.

**When to fetch.** Read `link_rules_rev` from `/sync/info` when the app starts and
after it reconnects, and fetch the rules when the value differs from the stored one.
`link_rules_rev` is `null` when the stored rules can't be read; the app keeps the copy
it has. A server without the field predates this route.

**How the server applies them, which the app must not contradict:**

- A task has at most one link while Microsoft To Do is the source. The server tries
  rules in array order, the title before the body for a `both` rule, and the first
  match becomes the link. Every other match only gets a highlight in the app.
- A task that already has a link, including the link Outlook adds to a flagged email,
  gets no new one.
- The server matches only the first 8,192 characters of a note.

**Running the patterns on Apple platforms.** `NSRegularExpression` (ICU) accepts the
syntax these rules use, including lookahead, lookbehind and named groups. Where it
differs:

- Flags: map `i` to `.caseInsensitive`, `m` to `.anchorsMatchLines` and `s` to
  `.dotMatchesLineSeparators`, and ignore `g`. Skip a rule whose flags include `u`, `y`,
  `d` or `v`.
- `\d` and `\w` match only ASCII in JavaScript but any Unicode digit or letter in ICU,
  so the app can mark a match the server won't link. The server's result is the one
  that counts.
- Skip a rule whose pattern fails to compile, rather than failing the whole set.

**What the app does with a match.** It builds the URL from `url_template` and opens it
only when the result is an `http` or `https` URL. A highlight looks different from the
task's real link and doesn't offer to edit or delete a link.

More than one link per task waits until the server is the source of record
(section 10); the feed's `links` array won't change shape.

### 4.8 Theme images and smart-list themes

Microsoft To Do can't store a custom background image, and it has no place for a
smart list's theme. The server keeps both for the app, so they sync between the app's
devices. They never reach To Do. These features need a blob store
(`capabilities.theme_images: true`).

**Theme images.** An image is uploaded once and can then be used by any number of
lists and smart lists.

```
POST /api/v1/theme-images?width=<px>&height=<px>[&brightness=<0..1>]
Authorization: Bearer <access token>
Content-Type: image/jpeg | image/png | image/heic
<the image bytes>
```

- The body is the image itself, at most 15 MiB. The server checks that the bytes are
  the type the `Content-Type` names and refuses anything else.
- The server doesn't decode the image. `width` and `height` (whole pixels, 1 to 20,000)
  and the optional `brightness` (a decimal number from 0 for black to 1 for white, the
  app's measure, with any number of digits) are
  stored as the app sends them and returned to every device.
- The `id` is derived from the bytes (the first 32 hex digits of their SHA-256), so it
  never changes and the same image uploaded twice gets the same `id`. Uploading again
  is safe: the second request returns the stored image.

| Status | Body |
| --- | --- |
| 201 | The new image: `{ "id", "content_type", "size", "width", "height", "brightness", "created_at" }` |
| 200 | Same body: these bytes were already stored. The stored `width`, `height` and `brightness` are kept. |
| 400 | `{"error":"bad_dimensions"}` or `{"error":"bad_brightness"}` |
| 413 | `{"error":"too_large"}` |
| 415 | `{"error":"unsupported_type"}`: not JPEG, PNG or HEIC, or the bytes don't match `Content-Type` |
| 501 | `{"error":"no_blob_store"}`: the deployment has no blob store |

Each image is a `theme_image` entity in the change feed, so a new image reaches the
app's other devices like any edit:

```json
{ "kind": "theme_image", "id": "3f9a…", "seq": 18100, "deleted": false,
  "data": { "content_type": "image/jpeg", "size": 2381120, "width": 3024,
            "height": 4032, "brightness": 0.42, "created_at": "2026-11-26T22:10:00Z" } }
```

The bytes come from:

```
GET /api/v1/theme-images/{id}
Authorization: Bearer <access token>
```

The response carries the image's `Content-Type`, `Content-Length`, `ETag: "<id>"` and
`Cache-Control: private, max-age=31536000, immutable`. An unknown or deleted `id` is a
404 with `{"error":"not_found"}`. The app caches images by `id` and never needs to
fetch one twice.

**A list's image.** Every list in the feed carries `image_id`: a theme image's `id`, or
`null`. The app sets it with `list.update { image_id }` (section 5.2). It is separate
from `theme`, which is To Do's own color and background and keeps round-tripping
unchanged. The app shows the list's To Do color behind the image, and alone when the
image can't be shown.

**Image style.** Each place an image is used has its own display settings, so one
image can be cropped differently on two lists. The image itself never changes. A list
carries them as `image_style`, set with `list.update { image_style }`, and a smart
list's theme carries them beside its `image_id`. `null` means the app's defaults.

| Key | Range | App default | Meaning |
| --- | --- | --- | --- |
| `focus_x`, `focus_y` | 0 to 1 | 0.5 | The point of the image kept in view when it is cropped to fill |
| `zoom` | 1 to 4 | 1 | Magnification |
| `shade` | -1 to 1 | 0 | A white wash when negative, a dark layer when positive |
| `blur` | 0 to 1 | 0 | Blur strength |
| `shade_dark` | -1 to 1, or `null` | `null` | The shade in dark mode; `null` means use `shade` |
| `card_opacity` | 0.2 to 1, or `null` | `null` | How opaque task cards are over the background in light mode; `null` means 1 (solid) |
| `card_opacity_dark` | 0.2 to 1, or `null` | `null` | The same in dark mode; `null` means use `card_opacity` |

An `image_style` has every key above, each a number in its range. The first five are
required. `shade_dark`, `card_opacity` and `card_opacity_dark` are optional: missing or
`null`, each is stored and sent as `null`. Anything else, a missing required key or an
extra key, is `rejected` with `invalid_field:image_style` (for a
smart list, `invalid_field:<key>`). A style can be set without an image, on a list
(`image_id: null`) or in a smart list's theme, so a color theme can carry card opacity
too.

**Smart-list themes.** One `app_settings` entity in the feed holds the theme of each
smart list. Its `id` is fixed for the server's lifetime, and it is always in a full
sync:

```json
{ "kind": "app_settings", "id": "a71c…", "seq": 18101, "deleted": false,
  "data": { "smart_lists": {
    "my_day":    { "color": "dark_blue", "image_id": "3f9a…",
                   "image_style": { "focus_x": 0.5, "focus_y": 0.3, "zoom": 1.2,
                                    "shade": 0.25, "blur": 0, "shade_dark": null,
                                    "card_opacity": 0.85, "card_opacity_dark": null } },
    "important": { "color": "dark_rose", "image_id": null, "image_style": null },
    "planned": null, "all": null, "completed": null } } }
```

Every key is present; `null` means the app's default. Tasks isn't here: it is the
default list (`wellknown: "defaultList"`), so its picture is that list's `image_id`. `color` is a name the app
chooses (lowercase letters, digits and `_`, up to 32 characters); the server stores
it without checking it against To Do's names. The app changes these with
`settings.update` (section 5.2).

**Deleting an image.** `theme_image.delete` removes an image nothing uses. One that a
list or smart list still uses is rejected with `theme_image_in_use`. The daily sweep
(section 4.9) also deletes an image nothing has used for 30 days.

### 4.9 Blob store and sweep

A deployment's blob store is one R2 bucket, bound as `BLOBS`. Attachment copies are
stored under `attachments/<sid>` and theme images under `theme-images/<id>`. Without
the binding, `capabilities.attachment_cache` and `capabilities.theme_images` are
`false`, downloads stream from Graph and the theme-image routes answer 501.

Once a day the server's cron sweeps the bucket. It deletes each attachment copy whose
attachment is no longer in the mirror, and each theme image that no list or smart list
has used for 30 days, counted from the first sweep that found it unused.

### 4.10 Client rules: smart lists and local search

The server computes no smart lists. Each client builds them from the mirror it holds,
and every client follows the rules below so that a smart list holds the same tasks, in
the same order, in every app. The Apple app's implementation was the source of these
rules.

Every smart list leaves out tasks in lists with `sync: "reference"`. "Today" is the
date as a bare `YYYY-MM-DD` in the owner's zone, which `GET /api/v1/sync/info` returns
as `timezone` (section 14.1), whatever zone the device is in. The feed's bare dates
and `my_day.committed_day` are in that zone too (section 4.2). `order` is the task's
`order` string from the feed (section 4.2), compared as text. "Open" means `status` is
not `completed`.

Every order value the server sends has one form: UTC, seven fractional digits, then
`Z`, for example `2026-11-28T23:10:17.0000000Z`. That covers a task's `order` and
`my_day.committed_order`, a step's `order`, and a list's or group's `sort_key`. In one
form, comparing them as text puts them in time order. A stand-in value a client makes
for a pending edit uses the same form. A mutation may carry any ISO 8601 instant; the
server stores it in this form.

These rules cover the smart lists and search. The order of tasks inside a regular list
is up to each client and is not part of this section.

Sorting follows SQLite's rule for nulls: in a descending sort a null value sorts last,
in an ascending sort first. Rows still tied after the listed keys sort by `id`
ascending, so every client shows one order.

| List | Holds | Order | A task created here gets |
|---|---|---|---|
| `my_day` | `my_day.committed_day == today`, any status. With the client's "show tasks due today in My Day" preference (default off), also open tasks with `due == today` and `postponed_day != today` | `my_day.committed_order` desc, then `order` desc | `myday.add` after the create |
| `important` | open, `importance == "high"` | `order` desc, then `created_at` desc | `importance: "high"` |
| `planned` | open, `due` not null (a reminder alone does not count) | `due` asc, then `order` desc | `due: today` |
| `all` | open | `order` desc, then `created_at` desc | nothing extra |
| `completed` | `status == "completed"`; a client may limit it to `completed_at >= since` | `completed_at` desc, then `modified_at` desc | nothing extra |

A completed task in today's My Day stays in `my_day` and is shown under a
"Completed" section of that list, in the same order as the rest of the list.

The sidebar count is the number of open tasks in the list. For `completed` it is the
number of tasks the list holds: completed tasks, limited by the same "completed since"
date when the client applies one to the list. A client may show no count for
`completed`; the Apple apps don't.

A completed task with no `completed_at` sorts last in `completed`, forms a final group
of its own in the grouping below, and is left out when a "completed since" date is
applied.

`completed` is grouped by completion date: one group per day for the 14 days up to
and including today, then six seven-day weeks counting back from the day before the
first of those days, then one group per calendar month. A date after today counts as
its own day.

**Local search.** A client searches its own mirror before it calls the server:

- The query's words are what is left after splitting it on runs of Unicode whitespace,
  the characters JavaScript's `\s` matches. A query with no words matches nothing.
  Every word must appear in the title, the note body's plain text, or the title of a
  step. Matching ignores case for ASCII letters only, as SQLite's `LIKE` does, so
  clients agree on every query.
- A body's plain text is its `content` when `type` is `text`. When `type` is `html`,
  it is the content with each tag (`<` to the next `>`) replaced by a space, the
  contents of `<script>` and `<style>` elements dropped (to their closing tag, or to
  the end when there is none), the entities `&amp;`, `&lt;`, `&gt;`, `&quot;`,
  `&apos;` and `&nbsp;` and numeric entities (`&#39;`, `&#x27;`) decoded, other
  entities and a numeric entity beyond U+10FFFF left as written, runs of whitespace
  collapsed to one space, and the ends trimmed. A `<` with no `>` after it is kept as
  text. So markup such as `div` or `href` never matches, and a word split by a tag
  (`ham<b>mer</b>`) is two words. The server indexes a body for `GET /api/v1/search`
  by the same rule.
- The scope is the whole mirror, reference lists included; or one list; or one smart
  list. A smart-list scope applies that list's "Holds" rule without its "open"
  requirement, because only "Include Completed" decides whether completed tasks
  appear, and it still leaves out reference lists. My Day's "due today" clause still
  requires the task to be open.
- Completed tasks are included unless the user turns off "Include Completed". A
  "completed since" date, when set, drops completed tasks completed before it, and
  those with no `completed_at`.
- Results fall into four groups in this order: open tasks whose title contains the
  first query word, open tasks whose title does not, completed tasks whose title does,
  completed tasks whose title does not. Only the first word is tested against the
  title, with the same ASCII-only case folding. Within a group, `order` desc, then `id` asc.
- "Search all history" calls `GET /api/v1/search` for the tasks the mirror does not hold.

---

## 5. Sending edits

### 5.1 Request

```
POST /api/v1/sync/mutations
Authorization: Bearer <access token>
Content-Type: application/json

{
  "client_id": "mac-01J…",
  "mutations": [
    { "id": "m-0190…", "at": "2026-11-23T21:04:05.123Z",
      "op": "task.create", "sid": "0190…",
      "fields": { "list_id": "0190…", "title": "Call Acme", "due": "2026-11-24" } },
    { "id": "m-0190…", "at": "2026-11-23T21:04:09.001Z",
      "op": "task.update", "sid": "0190…",
      "fields": { "title": "Call Acme re: renewal", "importance": "high" } },
    { "id": "m-0190…", "at": "2026-11-23T21:04:12.500Z",
      "op": "myday.add", "sid": "0190…", "position": { "after": "0190…" } }
  ]
}
```

- `id`: a UUID the app generates once per edit and keeps across retries.
- `at`: when the edit was made on the device. Used for conflicts (section 6).
- `client_id`: a per-install ID. Used in logs and, later, for APNs device routing.
- At most 25 mutations per request, plus a per-request time budget: mutations left
  when the budget runs out come back `skipped`. A mutation takes two or three
  sequential Graph or Substrate calls, so 100 would outlast client timeouts and cause
  the very retries idempotency then has to absorb (section 18.4). The subrequest limit
  on the paid plan isn't the constraint.

### 5.2 Operations

| `op` | Fields | Write-through (today's code path) |
|---|---|---|
| `list.create` | `name` | Graph `POST /lists`, then the new list is pinned `todo` (section 1.2) |
| `list.update` | any subset of: `name`, `sync`, `theme`, `group_id`, `image_id`, `image_style` (at least one) | `name`: Graph `PATCH`. `sync`: `config:lists`, applied to the mirror at once (section 1.2); nothing goes to Graph. `theme`, `group_id`: Substrate `PATCH taskfolders/{id}` (section 10.4). `image_id`, `image_style`: server only (section 4.8). Allowed on an excluded list. |
| `list.delete` | — | Graph `DELETE` |
| `list.reorder` | `position` | Substrate `OrderDateTime` on the folder (section 10.4) |
| `list_group.create` | `name`, optional `position` | Substrate `POST foldergroups` (section 10.4); without a `position` the group goes to the top |
| `list_group.update` | `name` | Substrate `PATCH foldergroups/{id}` |
| `list_group.reorder` | `position` | Substrate `OrderDateTime` on the group |
| `list_group.delete` | — | Each list in the group is moved out (Substrate `PATCH taskfolders/{id}`), then Substrate `DELETE foldergroups/{id}`. The lists stay. |
| `task.create` | `list_id`, any task field | Graph `POST`, then any Substrate fields |
| `task.update` | any subset of: `title`, `body`, `status`, `completed_at`, `importance`, `due`, `start`, `reminder`, `categories`, `recurrence` | Graph `PATCH` with only those fields. On a task an adapter owns, a text `body` goes to Graph with the adapter's comments below it (section 5.7) |
| `task.delete` | — | Graph `DELETE` |
| `task.move` | `list_id`, optional `position` | Substrate re-parent, with `move_task`'s fallback |
| `task.reorder` | `position` | Substrate `OrderDateTime`, via `reorder.ts` |
| `myday.add` | optional `position` | Substrate `CommittedDay`, then `CommittedOrder` when `position` isn't `top` |
| `myday.remove` | optional `postponed_day` (`YYYY-MM-DD`) | Substrate `CommittedDay` cleared. With `postponed_day`, `PostponedDay` set to it too, which is how To Do takes a task that is only due today out of My Day. Needs `capabilities.my_day_due_today`; an older server rejects the field. It gets no field clock |
| `myday.reorder` | `position` | Substrate `CommittedOrder`, via `my-day-order.ts`. The task and the `position` neighbour must be in today's My Day: committed to today, or open and due today (the "show tasks due today" clause in section 4.10's `my_day` row), and not postponed to today. Needs `capabilities.my_day_due_today`. A due-today task gets only `committed_order` and keeps `committed_day: null`. Otherwise the mutation is rejected with `task_not_on_my_day` or `reference_not_on_my_day`. Substrate keeps `CommittedOrder` to the whole second, so the server writes whole seconds and places `before`/`after` against the order the feed sorts by, directly beside the reference even when it is tied with its neighbours. When no whole second is free at the position, the server first rewrites `committed_order` on up to 20 neighbours on one side, which reach the feed as ordinary task changes; a move that would need more is rejected with `order_precision_exhausted` |
| `step.create` | `task_id`, `title`, `checked` | Graph `POST checklistItems` |
| `step.update` | any subset of: `title`, `checked` | Graph `PATCH` with only those fields |
| `step.delete` | — | Graph `DELETE` |
| `step.reorder` | `position` | Substrate `patchSubtask` |
| `link.create` | `task_id`, `url`, `title` | Graph `POST linkedResources` |
| `link.update` | any subset of: `url`, `title` | Graph `PATCH` with only those fields |
| `link.delete` | — | Graph `DELETE` |
| `attachment.delete` | — | Graph `DELETE attachments/{id}`, then the mirror row and the blob-store copy (section 4.6) |
| `theme_image.delete` | — | Server only (section 4.8): the image and its bytes. `rejected` with `theme_image_in_use` while a list or smart list uses it |
| `settings.update` | any subset of: `my_day`, `important`, `planned`, `all`, `completed` | Server only (section 4.8). `sid` is the `app_settings` entity's `id` |

`position` is a property of the mutation itself, beside `fields`; every other name in the
Fields column goes in `fields`. A field that isn't listed for the op, including a parent
reference (`list_id`, `task_id`) on anything but a create or `task.move`, makes the whole
mutation `rejected` with `unknown_fields:<names>`. A `position` on `list.create` is
`rejected` with `bad_position`. The server finds the parent of an existing step or link
from its `sid`.

A task's `body` is written in the feed's shape, `{ "type": "text" | "html", "content": … }`,
or as a plain string, which is text. `null` clears it. The server sends the type to Graph
as the body's `contentType`, so an HTML body stays HTML in To Do. Any other `type` is
`rejected` with `invalid_field:body`. A text write replaces an HTML body with that text,
so a client that edits part of an HTML note sends the whole note back as `html`. Needs
`capabilities.html_body`; an older server rejects an HTML body.

Steps nobody has dragged have no order value (`order: null` in the feed), and the app
shows them oldest first, below any ordered steps. Before a `step.reorder`, the server
gives every other unordered step of that task an order value in that shown order, so
the move has neighbors and nothing else appears to move. It costs one Substrate write
per unordered step, once per task.

A list's `theme` is written as `{ "color": name }`. Only the color is writable, and only
a name To Do renders: `blue` (every new list's value), `purple` (seen in To Do web) and
iOS To Do's 14 swatches,
in its picker order `dark_blue`, `dark_purple`, `dark_rose`, `dark_red`, `dark_green`,
`dark_teal`, `dark_grey`, `light_blue`, `light_purple`, `light_rose`, `light_red`,
`light_green`, `light_teal`, `light_grey`. Substrate stores any string, and To Do shows a name it doesn't know as no
theme at best, so any other name, a `background`, `null` or `""` is rejected with
`invalid_field:theme`. A color-only write keeps the list's background. `group_id` is a group's
`sid` from the feed, or `null` to take the list out of its group; an unknown group sid is
`rejected` with `unknown_list_group`. A `list.reorder` reference is a list or a group in
the list's own container: for a list in a group, another list in that group; for a
top-level list, another top-level list or a group. Any other reference is `rejected` with
`reference_not_sibling`. The default list can't be grouped or moved (`default_list`).
A group's `name` is any non-empty text. These ops, and the `list_group` ops, need
`capabilities.list_appearance_write`; without it they are `rejected` with
`list_appearance_unavailable`, or, on a server older than these writes, with an
unknown field or op. A server that reports `list_appearance` but not
`list_appearance_write` sends groups, order and theme in the feed and accepts none of
these edits.

`position` is `{ "before": sid }`, `{ "after": sid }`, `{ "top": true }` or
`{ "bottom": true }`. The server converts it to an order value with the existing
reorder math, using its own view of the neighbors. Sending neighbors rather than raw
order values keeps To Do's descending-`OrderDateTime` encoding out of the app, so the
encoding can change after Graph without an app update.

A list's `image_id` is a theme image's `id` (section 4.8), or `null` to remove the
image, and `image_style` is how it is shown (section 4.8). Each has its own field
clock. They are stored by this server and never sent to To Do, so they need
`capabilities.theme_images` rather than `list_appearance_write`; without it they are
`rejected` with `theme_images_unavailable`. An unknown or deleted image is `rejected`
with `unknown_theme_image`. A `list.update` may combine them with any other field.

Each `settings.update` field is one smart list's theme, `{ "color": name or null,
"image_id": id or null, "image_style": style or null }` (a key left out is `null`), or
`null` for the app's default. The value replaces the
smart list's whole theme, and each smart list has its own field clock (section 6), so
two devices that change different smart lists don't overwrite each other. A bad
`color` or a value of another shape is `rejected` with `invalid_field:<key>`; an unknown
image with `unknown_theme_image`.

Attachments are uploaded through a separate endpoint (section 5.6), not this batch,
because the body is binary. They are deleted here, with `attachment.delete`.

In standalone mode (section 10) every op writes the server's index and nothing goes to
Graph or Substrate; the Write-through column doesn't apply. On a standalone server without
a blob store, the attachment upload and download routes answer `501` with
`{"error":"attachments_unavailable"}` (section 10.2). No attachment row can exist
there, so `attachment.delete` is `rejected` with `unknown_attachment`. The MCP tools
that manage Graph sync answer `unavailable_in_standalone_mode` there; no sync mutation does.

### 5.3 Response

The status is `200` whenever the batch was parsed, even if every mutation failed. The
per-mutation results are what the app acts on.

```json
{
  "cursor": "k3v9.18460",
  "results": [
    { "id": "m-…", "status": "applied", "sid": "0190…" },
    { "id": "m-…", "status": "applied", "sid": "0190…",
      "superseded_fields": ["importance"] },
    { "id": "m-…", "status": "failed", "error": "graph_unavailable", "retry": true }
  ]
}
```

| `status` | Meaning | App action |
|---|---|---|
| `applied` | Written to Graph and the mirror. `superseded_fields` lists fields skipped because a newer edit already set them (section 6). | Drop from the queue. |
| `duplicate` | This `id` was already applied. The stored result is returned. | Drop from the queue. |
| `rejected` | Will never succeed: validation error, unknown `sid`, entity deleted, `list_excluded` (it touches an excluded list, section 1.2), or `mutation_id_conflict` (this `id` was already used by another caller, or for another `op` or `sid`; section 5.4). `error` names the reason. | Drop, and revert the local change by pulling. |
| `failed` | Not applied. `retry: true` for throttling or Graph outages; `false` otherwise. | Retry later if `retry`, else treat as rejected. |
| `skipped` | An earlier mutation in this batch for the same entity failed, so this one wasn't tried. | Retry with the batch. |

Mutations run **in order**, one at a time. Substrate rejects parallel calls on one
mailbox anyway, and order matters for a create followed by edits. After the batch, the
response carries the new cursor. The app still pulls to get the authoritative state;
the WebSocket also announces the change to every other device.

### 5.4 Idempotency

```sql
CREATE TABLE applied_mutations (
  mutation_id TEXT PRIMARY KEY,
  state       TEXT NOT NULL,      -- 'pending' | 'done'
  result_json TEXT,
  principal   TEXT NOT NULL,      -- who sent it (section 15.2); "edited by" for sharing
  at_ms       INTEGER NOT NULL,
  op          TEXT,               -- the op and sid the id was first sent with
  sid         TEXT
);
```

1. Before any Graph call, the server inserts the mutation as `pending`. If the row is
   already `done`, it returns the stored result as `duplicate`. An `id` already used
   by another caller (an adapter versus the owner's apps, or another adapter), or with
   another `op` or `sid`, is `rejected` with `mutation_id_conflict` instead, and the
   stored row is left as it is. All the owner's apps count as one caller.
2. After the Graph call and the mirror write, it stores the result and marks the row
   `done`, in the same SQLite transaction as the mirror write.
3. Rows are kept for 30 days, longer than the app keeps an unsent edit.

The hard case is a crash or timeout **after** Graph accepted a create and **before**
step 2. A plain retry would create a second item. A create whose earlier attempt may
have reached Graph first looks for what it made, and adopts it under the app's `sid`
if exactly one item matches:

| Create | Matched by |
| --- | --- |
| `task.create` | same title in the target list, created after the earlier attempt began |
| `step.create` | same title on the task, created after the earlier attempt began |
| `link.create` | `externalId` equal to the `sid` (the server sets it on every link the app creates) |
| `list.create` | same name, and first seen by the server after the earlier attempt began or not seen yet (lists have no creation time) |

More than one match is `rejected` with `ambiguous_create`; the app shows it to the
owner. An update or delete is safe to repeat as-is.

### 5.5 Where the code lives

The MCP tool handlers in `register-tools.ts` (about 4,800 lines) are closures bound to
`McpServer`. Neither this API nor ROADMAP §1 can reuse them as they stand. The first
build step extracts the write logic into `packages/core/ops/` — plain functions taking a
`GraphClient`, an optional `SubstrateClient`, and the index — and makes the MCP tools
call them. Existing MCP tests guard the refactor. The sync mutation handler and the
§1 routes then call the same functions, so the three surfaces can't drift.

### 5.6 Uploading an attachment

```
POST /api/v1/attachments?task_id=<task sid>&sid=<new attachment sid>&name=<file name>
Authorization: Bearer <access token>
Content-Type: <the file's type>
<the file's bytes>
```

The body is the file itself, at most 25 MiB, To Do's limit. The server attaches it to
the task through Graph: in one request up to 3 MB, otherwise through an upload
session. With a blob store it also keeps a copy (section 4.6). The task then arrives
in the feed with the new entry in its `attachments`, and the push socket announces it.

- `sid` is the new attachment's `sid`, chosen by the app (a UUID), as for any create.
  It is also what makes a retry safe: sending the same upload again with the same
  `sid` returns the first result without attaching the file twice. A retry after a
  failure that may have reached Graph adopts the attachment the first attempt made:
  one with the same name and the same bytes that no other create claimed and that
  wasn't on the task before the first attempt began. A file already on the task is
  never adopted, even an identical one; the retry attaches a new copy instead. When
  more than one attachment qualifies, the upload is refused with `ambiguous_create`.
- `name` is the file name To Do shows, 1 to 255 characters after the server removes
  control characters and path separators.
- `Content-Type` is stored as sent when the server can't tell the type from the
  bytes. A recognised type in the bytes wins.

The response has the shape of a mutation result (section 5.3):

| Status | Body |
| --- | --- |
| 200 | `{ "status": "applied", "sid": "…", "cursor": "…" }`, or `"status": "duplicate"` for a repeat of an upload that was applied |
| 400 | `{"error":"bad_request","detail":"…"}`: a missing or malformed parameter |
| 404 | `{"error":"unknown_task"}` |
| 409 | `{"error":"list_excluded"}`, `{"error":"sid_in_use"}` or `{"error":"in_progress","retry":true}` |
| 409 | `{"error":"ambiguous_create"}`: a retry found more than one attachment it could have made (see `sid` above). The app shows it to the owner. |
| 413 | `{"error":"too_large"}` |
| 502, 503 | `{"error":"graph_…","retry":…}`, as for a download (section 4.6) |
| 503 | `{"error":"write_busy","retry":true}`: other writes held the server's write queue too long. Send the same upload again. |

A repeat of an upload that was refused with `sid_in_use` or `ambiguous_create` gets the
same `409` again, not `duplicate`.

`capabilities.attachment_upload: true` says the server has this route.

### 5.7 Adapters

An adapter is a server-side client that keeps tasks in step with another service,
such as a ticket system. It sends the same mutations through its own entry point with
a credential of its own, not the owner's token. It creates, moves and adopts tasks only
within the lists the owner put in its scope, and edits or deletes only tasks it owns,
wherever they are. Any other mutation is `rejected` with `adapter_scope`. The same
answer is given whether or not the target exists outside the adapter's scope.

A task is the adapter's when the server holds an ownership row for it. Only two
mutations write that row: an adapter's `task.create` and an adapter's adoption
`link.update`. A link whose `external_id` merely starts with an adapter's prefix (its
id followed by `:`) doesn't make the task the adapter's. Removing an adapter deletes
every task it owns.

**Fields only an adapter may send.** From the owner's apps each of these is
`unknown_fields`, as it would be without adapters.

| Op | Field | Meaning |
| --- | --- | --- |
| `task.create` | `source_external_id` | Required. The adapter's mark for the task: its prefix and the upstream id, such as `example:42`. Each mark names one task. |
| `task.create` | `link` | `{ "url", "title", "external_id" }`, or `null` for a task without a link. `url` must match the adapter's link pattern and `external_id` must equal `source_external_id`. |
| `task.update` | `source_comments` | The upstream comments, the full list each time: `[{ "author", "at", "edited_at", "text" }]`: `author` at most 200 characters, `at` and `edited_at` (or null) ISO 8601 times with at most millisecond precision, `text` plain text. Any other shape is `invalid_field:source_comments`. |
| `link.update` | `external_id` | Adoption: the mark for a task the adapter didn't create. Sent with `url`, the task's current link. |

`status` in an adapter's `task.update` is `completed` or `reopen` (any other value is
`invalid_field:status`). `completed` remembers the status it replaces; `reopen` puts
that status back, or `notStarted`, and changes nothing on a task that isn't completed.
`reopen` from the owner's apps is `invalid_field:status`. An adapter can't send
`completed_at` (`invalid_field:completed_at`): completion goes through `status`. The
`url` of an adapter's `link.create` must match its link pattern (`invalid_field:url`).

**`task.create`.** The server creates the task, writes the ownership row, then creates
the link. If the link can't be created, the server deletes the task again and the
mutation fails; a later attempt with the same `sid` starts over. When a retry of the
same mutation finds a task with the same title (section 5.4), it takes that task only
if the task already carries the create's marked link. Otherwise, or when the create has
no link, the retry is `rejected` with `ambiguous_create` and the task stays the owner's:
it may be one the owner made by hand. A mark another task
already holds, or a link `url` already on a live task in the adapter's scope, is
`rejected` with `duplicate_link`. A new `task.create` with the `sid` of a task the
adapter owns answers `sid_in_use` while the task exists and `deleted` after; a resend of
the create that made the task (the same mutation `id`, section 5.4) answers `applied`.

**Adoption.** A `link.update` with `external_id` and `url` makes a task the adapter's.
The task must be in a scope list, owned by no adapter, and its link's URL must match
the adapter's link pattern and equal `url`; otherwise the result is `adapter_scope`. A
mark another task holds is `duplicate_link`. The server writes the ownership row, then
the link's `external_id`: by changing it in place when the server variable
`ADOPT_PATCH_EXTERNAL_ID` is `true`, otherwise by deleting the link and creating it
again from `url` with the same `sid`. A retry that finds the link gone creates it from
`url`.

The adapter may send the same `link.update` for a task it already owns, wherever the
task is, to mark one of its links again (a link whose mark went missing). The mark
must be the one the ownership row holds; any other is `adapter_scope`.

**Comments.** The server keeps the newest 50 comments by `at`, then drops the oldest
until the stored comments, serialized as JSON with every field, are at most 32 KiB,
and counts what it dropped. A change to the
stored comments puts the task in the change feed, where they are `source.comments`
(section 4.2).

**Comments in Microsoft To Do.** Graph keeps one note per task, so in Graph mode the
server writes an owned task's note as the description, a blank line, a separator line
and the comments:

```
<description>

⸻ Comments (from <name>) · managed by Potem ⸻
**<author>** · <YYYY-MM-DD HH:mm UTC>
<text>

**<author>** · <YYYY-MM-DD HH:mm UTC>
<text>
```

`<name>` is the adapter's display name; without comments nothing follows the
description. A description line that starts with `⸻ Comments (from ` is written with a
backslash in front (and one backslash more when it already starts with backslashes).
The server writes this text when an adapter's `task.update` changes the comments
(only then: an unchanged list writes nothing to Graph) and whenever a text `body` is
written to an owned task, by the adapter, the owner's apps or MCP. For comments alone
it first reads the note from Graph and keeps the description Graph holds, so an edit
made in To Do that hasn't reached the server yet is kept. Text below the separator is
the server's: an edit made there in To Do is replaced on the next write. An HTML `body`
is written as sent, without the comments, and while the note in Graph is HTML an
adapter's comments-only update writes nothing to Graph.

When a note comes back from Graph, the server cuts it before storing it: everything
from the first separator line is dropped, with the white space at the end of what is
left. A line counts as the separator line whatever its line ending and trailing white
space. The rest of the note is kept as Graph sent it, line endings included, so a note
with no separator line is stored byte for byte (less the backslash on an escaped line).
The feed's `body` is what is left. A note with `⸻ Comments (from ` anywhere else
(inside HTML, in the middle of a line), an HTML note, or a note over 1 MiB can't be
cut: the server keeps the description it had and sets
`source.body_unreadable` to `true` until a note it can cut arrives; while it is set, an
adapter's comments-only update writes nothing to Graph. Standalone mode has no Graph
note: the comments are only in `source.comments`.

**The adapter's feed.** An adapter's `GET /sync/changes` carries the lists in its scope
(no other list, list group, theme image or app settings), the tasks in those lists, and
the tasks it owns wherever they are, including their deletions and a move to a list
outside its scope. Ownership is the server's current record: a task the adapter no
longer owns (its record forgotten, or the adapter removed and enabled again under the
same id) is not in its feed, nor are the deletions of tasks it owned before it was
removed. Its lists have `group_id` `null`, since it gets no list group records. Its cursors carry its scope's generation. When the owner adds a list
to its scope or removes one, its next pull with an earlier cursor answers
`410 cursor_reset`, and it starts over with a full sync of what the new scope holds. A
list the adapter makes itself (`list.create`) joins its scope without a 410. An owner's
cursor sent by an adapter is `410 cursor_reset`; an adapter's cursor sent with the
owner's token is `400 bad_cursor`. `backfill.remaining` and `backfill.failing` count
only the tasks its feed carries. `GET /tasks/{sid}` answers an adapter by the same rule and
is `404 not_found` for any other task. A task that isn't the adapter's and leaves its scope gets no
deletion record in its feed.

**A change of a task's owner is a change to the task.** When a task gains an owner (the
adapter's `task.create`, or its adoption `link.update`), loses one (the adapter lets go of
it) or changes owner, the server logs the task like any other change, so `source` in its
feed record is current for every reader: the apps' feed shows the new `source` (an object,
or `null` once the task has no owner) without anything else about the task changing. The
same holds when an adapter is removed: each of its tasks is logged with `source: null`.
Nothing is logged when nothing changed (a retried claim of the same owner). An adapter's
feed applies its usual rules to that record: it carries the task when the task is in a
scope list or the adapter owns it. An adapter that loses a task outside its scope lists
therefore sees nothing further of it, which is correct because it no longer owns it; the
record of a task still in a scope list arrives with `source: null`. A deleted task isn't
logged again.

**`list.delete`.** An adapter may delete only a list it created, and only while the
list is synced and holds no task on the server. Otherwise the result is
`adapter_scope`.

**Protection from other writers.** While an adapter is configured, no other writer can
give a link that adapter's mark or change an adapter's link:

| Error | When |
| --- | --- |
| `adapter_reserved_prefix` | An MCP tool sends an `external_id` that starts with a configured adapter's prefix. A link rule whose output would carry one skips that link and reports it as skipped. |
| `adapter_owned_link` | The owner's `link.update` or `link.delete`, or an MCP tool, changes the link of a task an adapter owns. Link rules never run on such a task. |
| `duplicate_link` | See `task.create` and adoption above. |

The owner's `link.create` and `link.update` never take an `external_id`: the server sets
it to the link's `sid` (section 5.4). A link that arrives from Microsoft To Do is stored
as it is and makes no task an adapter's.

### 5.8 Adapter settings and the adapter's report

The owner's apps manage adapters through the routes below, with the owner's token. The
server relays settings and actions to the adapter and rebuilds each answer. An adapter
reports its own state through `/adapter/self` with its credential. Each route refuses
the other kind of caller: an adapter calling an owner route gets
403 `adapter_forbidden`, and the owner calling `/adapter/self` gets 404 `not_found`.

The apps show adapter settings only when `capabilities.adapters` in `/sync/info` is
`true` (section 14.1). It is `true` when the server's `ADAPTERS` variable names at least
one adapter. `/sync/info` also lists them in `adapters`:
`[{ "id", "name", "icon", "state", "synced_fields", "problem" }]`. An empty or invalid `ADAPTERS`
gives `false` and `[]`.

`problem` is `null`, or a short code the adapter reports while something needs the owner
and it stays in its state: the Ninety adapter sends `token_expired`, `token_refused`,
`budget_too_small` and `deletions_held`. The apps show a bar across the main window, one
line per adapter with a link to its settings:

| `problem` | Line |
|---|---|
| `token_expired` | "<name> sync is paused: the token expired." |
| `token_refused` | "<name> sync is paused: <name> refused the token." |
| `budget_too_small` | "<name> can't finish a sync within its limit of calls." |
| `deletions_held` | "<name> is holding deletions for you to confirm." |
| any other code | "<name> needs attention." |
| `null`, with `state` `error` | "<name> sync stopped with an error." |

An adapter whose `state` is `off` or `removing` gets no line. `/sync/info` isn't part of the
change feed, so the apps read it again on each push-socket `hello`, every 5 minutes while
shown, and after any adapter save or action.

An adapter's `state` is one of `off`, `enabling`, `active`, `paused`, `error` and
`removing`. An adapter the server holds no state for is `off`.

**Errors every owner route can return.**

| Status | Body | When |
| --- | --- | --- |
| 404 | `not_found` | The id isn't in `ADAPTERS`, or the action isn't one listed below. |
| 409 | `busy`, with `"retry": true` | The adapter could not start the owner's save or action within 5 seconds because a sync pass was still running, or the server had already given up on the request. A `remove` also answers it when its own 8 seconds were spent before the answer was ready. Nothing was applied; the app sends the same request again. |
| 409 | `stale_settings` | A `PUT` carries a `rev` other than the adapter's current one. The app reloads the settings with `GET` and sends the save again. |
| 409 | `invalid_state`, with `"reason": "forget_pending"` and `"state": "error"` | An identity change (the owner of the index is someone else now) has not yet reached this adapter: the server told it to wipe its own store and has not had a 2xx back. Every settings route and action for the adapter is refused until it has, except the list in `GET /adapters`. The server tries again before it answers and on its own heartbeat; the app waits and sends the request again. |
| 413 | `body_too_large` | The owner's body is over 64 KiB. |
| 500 | `invalid_configuration` | `ADAPTERS` doesn't parse. |
| 502 | `adapter_bad_response` | The adapter answered with a status other than 200, 204, 409 or 422; with a body that is empty, isn't JSON or is over 256 KiB; or with a `Set-Cookie` header. |
| 503 | `adapter_unavailable` | The server can't reach the adapter, or the adapter takes over 10 seconds, or the server can't read whether a forget is pending (the owner's request is refused rather than let through). The answer carries `Retry-After: 30` and `"retry": true`. |

**How the server relays.** The adapter gets the owner's method and body and, of the
owner's headers, only `Content-Type`. Each request carries a fresh
`X-Potem-Request-Id`. The owner gets the adapter's status (200, 204, 409 or 422) and
JSON body. The server sets the headers itself, `Content-Type` and
`Cache-Control: no-store`, and no header of the adapter's reaches the owner. A 204 has no body.

#### `GET /api/v1/adapters`

Answers every adapter in `ADAPTERS` as `[{ "id", "name", "icon", "state",
"synced_fields", "problem" }]`, the same entries as `/sync/info`'s `adapters`.

#### `GET /api/v1/adapters/{id}/settings`

Answers the adapter's settings with `list_choices` added: the owner's lists that aren't
excluded from sync, as `[{ "sid", "name" }]`. The adapter's answer must hold a `schema`
the server can read (`{ "fields": [{ "id", "type", "fields"?, "repeat"? }] }`), or the
owner gets 502 `adapter_bad_response`. A field of type `list_ref` names one of the
owner's lists. The server remembers where the form's `list_ref` fields are, to check
the next `PUT`.

The answer has the adapter's own fields beside `schema` and `list_choices`: `values` (a secret
appears only as `{ "set", "expires" }`, never its value), `rev` (the
settings revision a save must send back), `status` (the adapter's report, for the app to show)
and `public_key` (a base64url P-256 point; the app seals each secret to it, binding the field id
and `rev`; see `packages/adapters/seal-vector.json` for the shared test vector). `public_key` is
`null` while the adapter is `removing`: it makes no key then and accepts no secret, and a `PUT`
in that state is 409 `invalid_state` with `state` `removing`. When an earlier `PUT`
of the owner's never finished (the relay timed out, 503, after the adapter had saved), the
server settles it here: the lists in `values` that the owner's `PUT` named join the scope.
The unfinished `PUT` stays open, and each later `GET` adds what the adapter then reports of
it, until every list it named is in scope, a newer `PUT` of the owner's replaces it, or the
adapter refuses it. A list deleted or excluded since the `PUT` is dropped from it. The
adapter's `values` can confirm lists the owner chose and can never add another.
The app reloads the form with this `GET` after any 503, so the scope is right by the time
the owner sees it. A `GET` with no unfinished `PUT` changes nothing.

The rest of the answer is the adapter's own: `values`, `public_key`, `rev` and `status`.
`public_key` is the key a secret is sealed to (base64url, uncompressed P-256), or `null`
while the adapter is removing; the app then offers no secret input. `rev` is the settings
revision the form was read at. A secret field in `values` is `{ "set": boolean,
"expires": "YYYY-MM-DD" | null }` and never holds the secret.

**Schema fields the apps render.** Each field has `id`, `type` (`secret`, `boolean`, `number`,
`date`, `text`, `list_ref`, `choice`, `multi_choice` or `group`), `label`, and optionally
`help`, `default`, `min`, `max`, `options` and `exclusive` (`[{ "value", "label" }]`) and
`fields` (a group's own fields). A group with `repeat: true` holds one set of its fields per
key, and its value is an object keyed by row key. When that group also has `rows`
(`[{ "key", "label" }]`), those are the only rows: the app shows one per entry, in the order
given, titles each by `label`, never shows the key, and offers no way to add or remove a row.
A row with no value in `values` is shown empty, and the app sends nothing for it until the
owner fills it in. With `rows: []` the app shows the group's `help` in its place. A repeat
group without `rows` takes keys the owner types.

The Ninety adapter's `teams` group always has `rows`: the teams the saved token can see, by
name, then any mapped team the token can't see, labelled `"<id> (not found in Ninety)"` so
the owner can clear it. Setup is two saves. The first stores the token and
`ninety_email`, and the adapter reads the token's teams as part of the token check (a team
read Ninety can't answer fails the save like the rest of the check). After it, the `GET`
lists the teams to map. Before any token has been read, `rows` holds only mapped teams, by
id, and `help` reads "Save Ninety token to show Teams". The adapter
reads the teams again during a sync pass at most once an hour.

A `list_ref` value is a list `sid`, `{ "new": "<name>" }` or `null`. Once the adapter has made
a list it was asked for as `{ "new": "<name>" }`, the `GET` answers that list's `sid` in its
place, so the form shows the list. Saving the same name again uses that list. The owner can
change a mapping at any time: another list, or "New list…". The next sync pass moves the
team's synced tasks to the new list.

**The Ninety adapter's `status`.** An adapter chooses its own `status`; the apps show the
fields below and ignore the rest.

| Field | Value |
| --- | --- |
| `state` | One of the states above. |
| `writes` | `"off"`, `"dry_run"` or a list of field names. |
| `dry_run_completed` | `true` once a dry run has finished a full pass since `writes` last changed. |
| `token_expires` | `YYYY-MM-DD`, or `null` when none is set. |
| `last_pass` | `null` before the first sync pass. Otherwise `{ "at", "state", "stopped", "errors", "blocked_lists" }`: `at` an ISO time, `stopped` a reason code or `null`, `errors` a count, `blocked_lists` the list `sid`s the pass refused to sync because their links aren't all read yet (`[]` when none; also `[]` for a report saved before the field existed). No reason is given per list: an app shows the name from `list_choices`. |
| `removal` | `null`, or `{ "done", "total" }` while the adapter is removing. |
| `role` | `"admin"` or `"member"` once the adapter has learned it from Ninety, else `null`. |
| `secrets_unreadable` | `true` when a stored secret (the Ninety token or the adapter's sealing key) can't be opened, for example after `ADAPTER_SEAL_KEY` changed; `false` otherwise. The form then shows the token as `{ "set": false }`, the answer is still 200, and a saved token replaces the unreadable one. The app tells the owner to paste the token again or remove the adapter. |
| `budget_too_small` | `true` while the last sync pass ran out of its call budget and changed nothing, so no number of passes would finish; `false` otherwise. The app tells the owner to ask whoever runs the server to raise the limit. |
| `pending_deletions` | The count of deletions held for `confirm_deletions`, or `null` when none is held. |
| `token_needed` | `"expired"`, `"refused"` or `null`. `expired`: the `token_expires` date has begun (from 00:00 UTC that day). `refused`: Ninety answered 401 to the token. Either way the adapter stays in its state (`active`) and syncs nothing until the token works; the app shows that the owner must act. See "The Ninety token" below. |
| `planned_writes` | `null` unless `writes` is `"dry_run"`. Otherwise the dry run's last 50 records, oldest first, each `{ "todo", "fields", "reason", "at" }`: `todo` a Ninety to-do id, `fields` field names, `reason` `"owner_edit"` or `"owner_deleted"`, `at` an ISO time. Never a title or text. |

`stopped` is one of `credential_revoked`, `token_refused`, `token_expired`, `identity_unknown`,
`identity_mismatch`, `deletions_held`, `not_configured`, `secrets_unreadable` or `exception`.
An app shows a code it doesn't know as it came. `errors` counts what went wrong in the pass without stopping it: among
them `budget_exhausted` (the tick spent its share of calls; the next tick goes on, and an
adapter that is still `enabling` stays so until a pass finishes) and `backfill_failing` (the server keeps failing to
read some tasks' links; nothing is held back for them).

**The Ninety token.** When the token's expiry date begins, an `active` adapter stops calling
Ninety and stays `active`, with `token_needed: "expired"` and `last_pass.stopped`
`token_expired`. It goes on by itself once a new token is saved; a `PUT` with a new token while
`token_expires` has begun is 422 on `token_expires`, so the owner enters the new date with it.
When Ninety refuses the token (401), an `active` adapter stays `active` with
`token_needed: "refused"` and tries the token again every 6 hours. `test_token`, any settings
`PUT`, or a new token tries it sooner: `test_token` ends the hold when Ninety takes the token,
and a `PUT` makes the next sync pass try. A token refused while the adapter is `enabling` still
moves it to `error`, as before. The owner gets one warning task, in the first mapped list,
renamed and reopened at each stage: 14, 7 and 3 days before the expiry date, when it begins,
and when Ninety refuses the token.

#### `PUT /api/v1/adapters/{id}/settings`

The body is `{ "rev", "values", "sealed_secrets"? }`. `rev` is the `rev` of the `GET` the
form was loaded with; a different one is 409 `stale_settings`. `values` is laid out as the
form, without its secret fields. `sealed_secrets` maps a secret field's id to the sealed
envelope `{ "v": 1, "epk", "nonce", "ct" }`, sealed at that `rev`; the server doesn't read
it. The answer is `{ "rev" }`, the new revision, and the app reads the form again. Each `list_ref` value is a list
`sid` from `list_choices`, `{ "new": "<name>" }` for a list the adapter will create, or
`null` for none. The server checks these values before it calls the adapter:

| Status | Body | When |
| --- | --- | --- |
| 400 | `bad_json` or `bad_settings` | The body isn't JSON, or isn't an object. |
| 409 | `stale_settings` | The server has no form for this adapter, or (from the adapter) the body's `rev` is not the current one. The app reloads the settings with `GET` and tries again. |
| 422 | `invalid_settings` | A `list_ref` value isn't one of the three forms, or names a list not in `list_choices`. `errors` lists `{ "field", "message" }`, with the field's path, such as `teams.42.todos`. |

**How the scope follows the owner's save.** The scope is set by the lists the owner's
`values` name, never by anything the adapter answers (its `rev` and `values` included).
The server keeps its own count of the owner's saves per adapter:

- **Removals take effect at once.** Before the adapter is called, every scope list that
  the owner put there and this `PUT` doesn't name leaves the scope, whatever the adapter
  then answers: 200, 204, 409, 422, 503 or a timeout. The app shows a removed list as
  removed immediately.
- **Additions take effect when the adapter saves.** A list this `PUT` names that isn't in
  scope yet joins when the adapter answers 200 or 204 (a 204 confirms like a 200), and only
  while this is still the owner's latest `PUT`. A newer `PUT` supersedes it, and a late
  answer to the older one adds nothing. If the adapter refuses (409, 422, or any other
  answer, even an unreadable one), the additions are dropped for good and no later `GET`
  adds them. If it can't be reached or times out (503), the outcome is unknown: the additions
  don't happen yet, and the next `GET` adds the ones the adapter's `values` report. The app shows an added list once the save answers 200 or 204,
  or after the next `GET` following a 503.
- A list the adapter created itself stays in scope throughout.
- A change of scope answers the adapter's next pull with 410 `cursor_reset` (section 5.7);
  a save that leaves the scope as it is does not.

#### `POST /api/v1/adapters/{id}/actions/{action}`

`action` is one of `enable`, `pause`, `resume`, `test_token`, `remove` and
`confirm_deletions`. The server forwards the action and its body to the adapter.

`enable` also hands the adapter a new credential in the
`X-Potem-Adapter-Token` header. The adapter answers 422 `token_missing` when it holds no
Ninety token (a revoked credential removes the token, so the owner pastes a fresh one
before enabling again). The server first sets the adapter to `enabling`.
When the adapter is in a state other than `off` or `error`, the server answers
409 `invalid_state` with the current `state` and doesn't call the adapter. When the adapter
saves (200 or 204), the new credential replaces the old one. Otherwise the server puts
back the state it replaced and keeps the old credential. An enable cut off for over 30
seconds no longer blocks the next one. When a later enable takes over in this way, the
earlier one answers 409 `invalid_state` even if the adapter saved, and its credential
isn't kept.

Every other action reaches the adapter whatever the state, so the owner can `pause` or
`remove` an adapter that is stuck in `enabling`.

**`remove`.** The body decides what it does:

- No `confirm` (`{}`): a preview. The adapter answers 200 `{ "preview": { "tasks", "lists" } }`,
  the counts of what removing deletes, and changes nothing. When the server had already
  refused the adapter's credential (it forgot the adapter, or holds it under a newer
  credential), the answer carries `"credential_revoked": true`, and the counts are 0.
- Whatever the body, when the adapter can't open its own stored credential (for example after
  `ADAPTER_SEAL_KEY` changed) it answers 422 `secrets_unreadable` and changes nothing: it may still
  own tasks it can no longer find out about. The app then offers the server-only step below.
- `{ "confirm": "<name>" }`, the adapter's `name` from `ADAPTERS`: the removal starts. The answer is
  200 `{ "state": "removing", "preview", "credential_revoked"? }`. A `confirm` that isn't the
  name is 422 `confirmation_mismatch` with the same `preview`. The server only forwards this body,
  and when the adapter can't answer (503 `adapter_unavailable`, 502 `adapter_bad_response`, or 409
  `busy`) nothing is deleted on the server.
- `{ "confirm": "<name>", "server_only": true }`, the `server_only` flag: the server alone deletes what it holds for the
  adapter (its credential, scope, ownership rows, remembered form and state) and answers 200
  `{ "removed": "server_only" }`. It never calls the adapter. The tasks and lists stay. The
  adapter's own copy of its credential, token and settings isn't touched, but the credential
  no longer opens anything on the server, and enabling again needs a fresh token. A wrong `confirm`
  is 422 `confirmation_mismatch`, and a `server_only` that isn't a boolean is 422
  `invalid_request`; `false` is the same as leaving it out. An app offers this step only after the
  plain remove answered `adapter_unavailable`, `adapter_bad_response` or `secrets_unreadable`: it is the way out of an adapter that
  can't answer, never a fallback for a refusal, a `busy` or a mismatch.

**`confirm_deletions`.** The body is `{ "count": <integer> }`, the `pending_deletions` the app
showed. A `count` that isn't an integer, or isn't the number held now, is 422
`confirmation_mismatch`, and nothing is released.

**Revoking every connection.** The owner's `revoke_all_connections` also ends every adapter's
credential on the server: each adapter that isn't `off` becomes `error`, its credential is
deleted, and the settings, scope and synced fields stay. The app sees `credential_revoked`
and the `error` state, and enabling again needs a fresh Ninety token.

**An identity change.** When the owner signs in as a different Microsoft account, the server
wipes its own state and sends each configured adapter `POST /forget` (a server-only route that no
owner request reaches), which wipes the adapter's store, its Ninety token included. The server
marks each adapter forget-pending first and clears the mark only on the adapter's 2xx; see the
`forget_pending` refusal above.

#### `GET /api/v1/adapter/self`

Answers the adapter's own state and what it needs to know before it writes:

```json
{
  "state": "active",
  "synced_fields": ["title", "due"],
  "sub_resources": true,
  "backfill_remaining": 0,
  "backfill_failing": 0,
  "look_alike": 2
}
```

`sub_resources` is the server's `capabilities.sub_resources` (section 14.1).
`backfill_remaining` counts the tasks in the adapter's feed whose steps, links and
attachments the server hasn't read yet, the same count as `backfill.remaining` in its
feed. `backfill_failing` counts those the server gave up on after repeated failures,
the same count as `backfill.failing`. `look_alike` counts the tasks in its scope lists whose link carries its mark but
that no adapter owns (section 5.7).

#### `PUT /api/v1/adapter/self`

The adapter reports its state as `{ "state", "synced_fields", "problem"?, "removed"? }`, where
`problem` and `removed` are optional. `state` is one of the six states other than `enabling`, which
only the server's `enable` enters. `synced_fields` lists the fields it keeps in step,
each at most once, from `title`, `body`, `due` and `status`. `problem` is `null` or a code of
1 to 40 characters, a lowercase letter then lowercase letters, digits and underscores; a
report without one clears it, and so does any state the server sets itself. Any other key or value is
400 `bad_self`, and a body over 16 KiB is 413 `body_too_large`. A report the server
accepts answers 204.

While an `enable` waits on the adapter, a report is 409 `invalid_state` with `state`
`enabling`. The adapter reports again after it has answered the enable. An enable cut
off for over 30 seconds no longer blocks a report.

To finish a remove, the adapter sends `{ "state": "off", "synced_fields": [], "removed": true }`.
The server then deletes everything it holds for the adapter: its scope, its ownership
rows, its remembered form, its state and its credential. `removed: true` with another
state is 400 `bad_self`.

---

## 6. Conflicts: newest edit per field wins

"Newest" needs a definition. There are three writers: this app on several devices,
Microsoft To Do, and MCP tools.

- **App edits** carry `at`, the device time of the edit. The server clamps it to
  `min(at, server receive time)`, so a device whose clock runs fast can't win forever.
- **Server-side edits** (MCP tools, Graph delta) use the server's clock. For a delta
  change the server uses Graph's `lastModifiedDateTime`, applied to each column that
  differs from the stored row.
- A `field_clock(kind, sid, field, at_ms)` table stores the time of the edit that set
  each field's current value.

When a `task.update` arrives, each field whose stored clock is newer than the
mutation's `at` is dropped and reported in `superseded_fields`. The other fields go to
Graph. This only matters when an edit sat in a queue — the app was offline, or the
request was retried. Online, edits arrive in order and nothing is superseded. The
decisions note says the app is almost always online, so I expect this path to run
rarely; the logs will show how rarely.

What this doesn't do:

- **No merge inside a field.** A body edited on two devices keeps the newer whole body.
- **Delete wins over edit.** An edit to a deleted entity is `rejected` with
  `error: "deleted"`. An app that wants to keep the edit re-creates the task.
- **Microsoft To Do still has the last word on its own writes.** If a To Do edit
  reaches Graph after an app edit, the To Do edit wins, whatever its device time.
  Graph is the source of truth until the switch.

Invariants stay on the server, applied together: completing a task sets `status` and
`completed_at` in one write, and in Graph mode Microsoft creates the next instance of a
repeating task (section 10.1).

**Completion dates.** A `task.update` that sets `status: "completed"` without
`completed_at` is stamped with today's date in the owner's `TIMEZONE`. Left to itself,
Graph stamps the UTC day, which is tomorrow for an evening completion west of UTC. A
task that is already completed keeps its date, and a recurring task gets none (Graph
advances it to the next occurrence). When Graph answers a completion with a different
day than the one sent (it ignores the date while it still treats the task as completed,
for example a re-check moments after an uncheck), the server resets the task and sends
the date once more. Completions made in Microsoft's own To Do apps keep the UTC day
those apps write.

---

## 7. Push over WebSocket

### 7.1 Protocol

```
GET /api/v1/sync/socket        (WebSocket upgrade)
Authorization: Bearer <access token>
```

`URLSessionWebSocketTask` can set this header, so the token stays out of the URL and
out of logs.

Server → client messages:

- On connect: `{"type":"hello","cursor":"k3v9.18460"}`. The app pulls if its cursor is
  older.
- After any change: `{"type":"changed","cursor":"k3v9.18461"}`. The first change after
  a quiet spell is sent at once. Changes in the next 3 seconds are held and sent as one
  message with the newest cursor when the 3 seconds end, so a burst sends at most one
  message every 3 seconds. One edit can still send two: the write itself, then values
  the server learns a second or two later (Substrate's manual order, the first fetch of
  a new task's steps and links). The app pulls on each and coalesces any that arrive
  while a pull is running.
- Before closing for token expiry or revocation: `{"type":"reauth"}`.

The app sends nothing except WebSocket pings. A `ping` text message gets `pong`
through the hibernation auto-response, so it never wakes the Durable Object.

### 7.2 Cloudflare host

1. The Worker authenticates the upgrade like any `/api/v1` request (section 8), then
   forwards it to the `TodoIndex` singleton's `fetch()`. `TodoIndex` has no `fetch()`
   today; the new one accepts only this upgrade.
2. `TodoIndex` calls `ctx.acceptWebSocket(server)` (the hibernation API), and stores
   `{grant epoch, token expiry, client_id}` with `serializeAttachment`.
3. `IndexCore` gets a new port, `ChangeNotifier { announce(cursor): void }`, in
   `ports.ts`. The Cloudflare implementation sends to every socket from
   `ctx.getWebSockets()`, and closes any whose token has expired or whose epoch is
   stale, after sending `reauth`.
4. `revokeAllGrants` and `resetIdentity` close every socket.

**When the server announces.** After each committed write — not once per sync cycle.
`IndexCore` compares the log's highest `seq` with the last one announced, at the end
of each RPC that writes and after each resource in `runSyncCycle`. A burst of writes
inside one RPC sends one message.

**Webhook latency.** Today a webhook arms the alarm, and the next cycle walks the
roster delta and then every list in priority order (about 38 lists). The list that
changed may be near the end of that walk. The proposal makes `onChangeNotification`
mark the notified lists as hot, and `runSyncCycle` syncs hot lists first. With an
announcement after each resource, the path is: webhook → alarm → one list delta →
mirror write → `changed`. I expect that to be a second or two after the webhook; the
end-to-end test in the "done" criteria measures it.

The DO evicts from memory between events but the sockets stay open, so idle sockets
cost no duration charges.

### 7.3 Node host

- Add the `ws` package (no dependencies). Listen for `upgrade` on the server that
  `@hono/node-server`'s `serve()` returns, in `noServer` mode, for this one path.
- Authenticate the upgrade with the OAuth library's `getOAuthApi(options, env)
  .unwrapToken(token)` plus the same grant check (`grantRefusal`) the `/mcp` route
  uses. The upgrade never reaches the fetch-style handler.
- The `ChangeNotifier` implementation is an in-memory set of sockets. The Node host
  runs one process (`single-instance.ts` enforces it), so no cross-process fan-out is
  needed.
- The Node host's request rewrite to `SERVICE_BASE_URL` and the body caps don't apply
  to an upgrade. Cap incoming WebSocket messages at 1 KiB, since the protocol only
  carries pings.

### 7.4 Apple push notifications (later phase)

APNs plugs in at the same point. A second `ChangeNotifier` implementation sends a
background push to each registered device that has no open socket. Device tokens are
registered by a later `POST /api/v1/devices`, keyed by `client_id`. The server signs
APNs requests with an ES256 JWT from a `.p8` key held as a secret; WebCrypto does
ES256 on both hosts. Reminders are local notifications the app schedules from synced
data, so APNs is only for "wake up and pull", and iOS may throttle those.

---

## 8. Auth for apps

**Recommendation: the app is an OAuth client of the existing provider.** It gets the
same consent page, the same Microsoft sign-in, the same `OWNER_EMAIL` gate, and the
same grant epoch, so `revoke_all_connections` signs the app out like any MCP
connector.

The flow is authorization code with PKCE (S256) through `ASWebAuthenticationSession`,
with an **`https` callback on one fixed domain the app owns** — for example
`https://todo-app.<your domain>/oauth/callback` — that the app claims through an
Associated Domains entitlement. That domain serves
`/.well-known/apple-app-site-association` listing the app under the `webcredentials`
service, which `ASWebAuthenticationSession` checks for an `https` callback. A static
page is enough; this server also serves the file when `APPLE_TEAM_ID` and
`APPLE_BUNDLE_IDS` (comma-separated) are set, as `{"webcredentials":{"apps":["<team>.<bundle>", …]}}`
with `application/json` and no redirect. Unset, the path is a 404. The callback is deliberately **not** on each server's host: Associated Domains
are fixed when the app is built, so a per-server callback would need an app update for
every new server. An OAuth redirect URI doesn't have to share the server's host, so
every server can send its code to the same domain (section 14).
`ASWebAuthenticationSession` supports `https` callbacks from iOS 17.4 and macOS 14.4;
the app targets the current iOS and macOS releases, so that's no constraint. The OAuth
library already accepts `https` redirect URIs, so no library option changes.

A custom URL scheme is not used. Any app on the device can register the same scheme
and receive the code; PKCE stops it redeeming the code, but the `https` callback stops
it receiving the code at all. `allowPrivateUseRedirectUris` stays off.

**Client registration.** The app registers itself as a public client (no secret)
through dynamic client registration (`/register`) the first time it signs in to a
server, and stores the returned `client_id` with that account. Each server is its own
OAuth issuer, so a `client_id` built into the app would only work on one server
(section 14). The registration sends a fixed client name, so the consent page and the
grant list show the app the same way on every server.

**Token lifetimes.** Access tokens last one hour, and refresh tokens slide to 14 days
from last use (`workers/server/src/hosts/shared/oauth.ts`). An iPhone app left unused for two weeks
has to sign in again. That's the existing connector policy; changing it for the app
alone is possible later through the `tokenExchangeCallback`.

**Keeping an app token out of MCP, and an MCP token out of the sync API** (revised
after review, section 18.1). The earlier version of this paragraph said the library
accepts an `/mcp` token on every API route; that was wrong. In 1.2.3 the constructor
refuses an API route outside the canonical resource (`assertRouteCoveredByResource`),
and a token is accepted only on its own resource and its path descendants
(`audienceMatches`). So separation comes from **audience binding**, not a scope:
the provider moves to the library's role-based form (`OAuthAuthorizationServer` with
`resources: [<origin>/mcp, <origin>/api/v1]`, one `OAuthResourceServer` each). Claude's
connectors keep `<origin>/mcp` tokens; the app requests `resource=<origin>/api/v1`. A
token for one is refused by the other. The `sync` scope is dropped. **Before build:**
test that existing `/mcp` grants survive the change (the library keeps
`legacyGrantResource` for this).

### 8.1 Cloudflare Access in front of the app

**Status: built, off by default.** The server-side half is in the code
(`packages/core/auth/access.ts`, `workers/server/src/hosts/shared/app-signin.ts`). It stays off until the
owner sets `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`; with neither set, every path behaves
as it did before. The Access application itself is account configuration, which the
owner sets up (see **Turning it on** below).

On deployments that use it (section 16), Access is a second, independent gate: a request
must pass Access at the edge and then present a valid OAuth token for the `/api/v1`
resource. Neither layer trusts the other. The server also checks the Access token
itself, so a gap in the Access application's paths fails closed instead of open.

**Which paths Access covers.** One Access application on this hostname, with these
paths:

- `/api/v1/*` — every sync API path, including `/api/v1/sync/info`,
  `/api/v1/sync/socket` and `/api/v1/attachments/*`.
- `/app/signin` — the app's sign-in path (below).

These paths stay **outside** Access, because their callers can't complete an Access
login: `/mcp`, the OAuth endpoints (`/authorize`, `/auth/microsoft/callback`, `/token`,
`/register`, `/.well-known/oauth-*`), `/webhook` (Microsoft Graph), the single-use-link
`/upload` and `/download`, `/health`, and `/.well-known/apple-app-site-association`.

The anonymous `GET /api/v1/sync/info` probe is behind Access too. An app that probes a
server before signing in gets Access's login redirect instead of `{ server_id }`, which
is how it learns that Access is in front (section 16).

**What the server checks.** With Access configured, every `/api/v1` request, including
the WebSocket upgrade on both hosts, must carry an Access JWT that passes all of these
checks. The server checks them before the OAuth token, and refuses with `403
{"error":"access_denied"}` otherwise. When the team's keys can't be fetched, it answers
`503 {"error":"access_unavailable"}` with `Retry-After: 30` instead, so the app retries
rather than signing in again.

- RS256 signature by a key from `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`.
  The server caches the keys for an hour. A token signed by an unknown key ID triggers a
  refetch, at most once a minute. The fetch follows no redirects and times out after 5
  seconds. If a refetch fails, keys fetched in the last 24 hours keep working.
- `iss` is `https://<team>.cloudflareaccess.com`, and `aud` contains `ACCESS_AUD`.
- `exp` and `nbf` hold, with 60 seconds of clock skew.
- `email` equals `OWNER_EMAIL`, ignoring case. Service tokens carry no email, so they
  never pass.

The server reads the token from `Cf-Access-Jwt-Assertion` (added by Access to every
request it lets through) or, failing that, from the `cf-access-token` header the app
sends. Only the first one present is checked. It never trusts
`Cf-Access-Authenticated-User-Email` on its own, and it never logs a token or its
claims, only the reason for a refusal.

If only one of `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` is set, the server treats Access as
misconfigured: every gated path answers `503 {"error":"access_misconfigured"}`.

**How a native app passes Access.** Access accepts its session token in a
`cf-access-token` request header, which is how non-browser clients call
Access-protected APIs. The app gets that token during sign-in:

1. The app opens `https://<host>/app/signin?<its OAuth authorization parameters>` in
   `ASWebAuthenticationSession`: `response_type=code`, `client_id`, `redirect_uri`,
   `state`, `code_challenge` with `code_challenge_method=S256`, and
   `resource=<origin>/api/v1`. That path is behind Access, so the session shows the
   Access login first.
2. The server verifies the Access JWT as above. In a browser it also accepts the
   `CF_Authorization` cookie when the assertion header is absent. It refuses the request
   (400) when `resource`, `client_id`, `redirect_uri` or `code_challenge` appears more
   than once, or when `redirect_uri` isn't listed exactly in
   `ACCESS_HANDOFF_REDIRECT_URIS`. It then stores the
   Access token for ten minutes, sealed, bound to the request's `client_id`,
   `redirect_uri` and PKCE challenge, puts a handle to it in a `__Host-` cookie, and
   redirects to `/authorize` with the same parameters.
3. The authorization runs as it does for every client: consent page, Microsoft sign-in,
   `OWNER_EMAIL` gate. **The Microsoft step is kept.** A verified Access identity does
   not skip it, so the owner gate (UPN or object ID, identity-change wipe, grant epoch)
   is the same code for the app as for every MCP connector, and Access stays an extra
   gate rather than a replacement identity. With Entra as the Access identity provider,
   the Microsoft step is usually silent.
4. At the Microsoft callback, if the handle's record matches the authorization being
   completed and its redirect URI is still in `ACCESS_HANDOFF_REDIRECT_URIS`, the new
   grant carries the handle. When the app redeems the code at
   `/token`, the response adds two fields, and the grant keeps no trace of the token:

   ```json
   { "access_token": "…", "refresh_token": "…", "cf_access_token": "<Access JWT>", "cf_access_expires_at": 1795563933 }
   ```

   The Access token never appears in a redirect URL (section 18.7). The library has
   already checked the code, the PKCE verifier and the exact `redirect_uri` by then. A
   refresh doesn't return `cf_access_token`.
5. The app sends `cf-access-token` and `Authorization: Bearer` on every request,
   including the WebSocket upgrade. When Access answers with its login redirect instead
   of the API response, or `cf_access_expires_at` has passed, the session has expired
   and the app repeats sign-in. If the identity provider's session is still valid, that
   completes without a prompt.

Without Access configured, `/app/signin` is a 404 and the token response has no
`cf_access_token`. The app then signs in at `/authorize` directly.

**Not verified yet, because it needs a live Access application:**

- That Access accepts the `Cf-Access-Jwt-Assertion` value, which the server hands over,
  in the `cf-access-token` header. Cloudflare documents that flow with the
  `CF_Authorization` token; the two are expected to be the same application token.
- That Access adds `Cf-Access-Jwt-Assertion` to the WebSocket upgrade it proxies.
- How long the Access session lasts for this application (the application's session
  duration setting).

**Passkeys instead of emailed codes.** Access's one-time PIN is the emailed code.
Replacing it is an Access configuration change, not server code: add Microsoft Entra
ID as the Access identity provider and remove one-time PIN from this application. Entra
supports passkeys as a sign-in method, so a passkey stored in 1Password signs in to both
Access and the OAuth flow's Microsoft step, which is the same account the `OWNER_EMAIL`
gate already checks. Confirmed 2026-11-23: Microsoft sign-in with a passkey stored in
1Password works on this tenant.

**Turning it on.** The owner does these steps in the Cloudflare dashboard and the
deployment's configuration. Nothing in the repository does them.

1. In Zero Trust, add Microsoft Entra ID as an identity provider (Settings →
   Authentication).
2. Create a self-hosted Access application on the server's hostname with the paths
   `/api/v1/*` and `/app/signin`. Don't add `/mcp`, the OAuth endpoints, `/webhook`,
   `/upload`, `/download` or `/.well-known/*`.
3. Give it one Allow policy that includes only the owner's email, and allow only the
   Entra identity provider (remove one-time PIN).
4. Copy the application's audience (AUD) tag from its overview.
5. Set `ACCESS_TEAM_DOMAIN` (`<team>.cloudflareaccess.com`) and `ACCESS_AUD` on the
   Worker, as `vars` in the deployment's `deployment.jsonc`, then deploy it. `OWNER_EMAIL` must be the email
   Access reports for the owner.
6. Set `ACCESS_HANDOFF_REDIRECT_URIS` to the app's exact callback URI, for example
   `https://todo-app.<your domain>/oauth/callback` (comma-separated if there are
   several). Only these redirect URIs receive the Access token. Without this variable,
   `/app/signin` refuses every request, so a consent page approved for some other client
   can never hand that client the owner's Access token.
7. Deploy. Check that `GET /api/v1/sync/info` without a session redirects to the Access
   login, and that `/mcp` and `/.well-known/oauth-authorization-server` still answer
   without one.

On the Node host the same variables apply, with Cloudflare Tunnel and Access in front.

The bearer-token idea in ROADMAP §1 (`HTTP_API_TOKEN`) is for n8n. It isn't the app's
auth: a static secret can't be revoked per device and doesn't go through Microsoft
sign-in. Section 9 covers it.

---

## 9. Shared routing with the n8n HTTP API (ROADMAP §1)

Both surfaces live under `/api/v1`, behind one router and one auth layer:

```
packages/core/api/
  router.ts     # /api/v1/* path → handler; both hosts mount it
  auth.ts       # resolves a request to { principal, scopes } or a 401/403
  sync/         # changes, mutations, socket, attachments
  routes/       # the ROADMAP §1 per-tool routes (built later)
packages/core/ops/   # write logic shared by MCP tools, the sync API and §1 routes (section 5.5)
```

- The OAuth provider moves to the library's role-based form, with `/mcp` and
  `/api/v1` as separate resources (section 8, 18.1). The grant check runs in both.
- A static `HTTP_API_TOKEN` for n8n enters through the provider's
  `resolveExternalToken` hook, compared in constant time, and is valid only for the
  `/api/v1` routes n8n uses, never the sync routes (to verify: how the role-based form
  exposes `resolveExternalToken`). Cloudflare Access service tokens, the other §1 option, are
  checked at the edge before the Worker runs and need no code here.
- `router.ts` is in `packages/core`, so both hosts get it. On Node it is mounted in
  `createHandler`, behind the existing body caps.

Building the §1 routes isn't part of this work. Only the shared router, auth layer and
`ops/` extraction are, and they make §1 a matter of adding route files.

---

## 10. After Graph: the gap list

Standalone mode is built: a server whose index is the source of truth, with no Microsoft
sync. The switch that turns an existing Graph-mode server into a standalone one is not built.
Section 10.4's Graph-mode half (a mirror of list groups and sidebar order) is also built.

**Precondition for the switch:** the sub-resource backfill (section 1.1) reports
`remaining: 0` and `failing: 0`, and every attachment's bytes are in the blob store
(section 10.2).
Anything not captured before Graph is turned off is lost, so the switch refuses to run
until both hold.

One setting selects the mode: `SYNC_SOURCE=graph` (the default) or `standalone`. The server
reads it once, when the index is empty, and stores the result in the index. After that
the stored mode wins:

- An index that already holds a list, a task or Microsoft tokens is stored as `graph`,
  whatever `SYNC_SOURCE` says.
- When `SYNC_SOURCE` disagrees with the stored mode, or isn't `graph` or `standalone`, the
  server runs no sync and `/health` answers `503` with
  `{"ok":false,"service":…,"version":…,"error":"sync_source_mismatch","stored":…,"configured":…}`
  (the Node host adds `"host":"node"`). A healthy `/health`
  reports the mode as `source`. When the index itself can't answer, `/health` answers
  `503` with `"error":"index_unavailable"`.

In `standalone` mode the mutation handler and the MCP tools call the same `ops/` functions
(section 5.5) in their standalone form, which write the index directly, one transaction per
op. Delta sync, webhooks (`404`), subscriptions, the Substrate scans and the Microsoft
token chain are off. The MCP tools that exist only for Graph sync (`resync`,
`subscription_status`, `recreate_subscriptions`) answer `unavailable_in_standalone_mode`.
Every other MCP tool reads and writes the index and makes no Microsoft call; the read
tools return the same shapes as in Graph mode. A tool that reaches for a Microsoft token
anyway is answered `unavailable_in_standalone_mode`. Clients read the mode from
`capabilities.source` (section 14.1).

A fresh standalone index starts with one list: the default list, named "Tasks"
(`wellknown: "defaultList"`, `sort_key` `null`). The server writes it when it first
stores the mode, and the feed carries it like any other list. It can't be deleted or
grouped, as in To Do. Every list created in standalone mode gets a `sort_key` at the top of
the sidebar, so any of them can be a reorder's reference.

In standalone mode an excluded list (section 1.2) is hidden, not dropped. The index is the
only copy of its tasks, so it keeps them: the feed sends the list and each of its tasks
as deletion records, a full sync leaves them out, and `GET /tasks/{sid}` answers 404.
Switching the list back on sends the list and its tasks again under the same ids. The
MCP tools still read a hidden list's tasks.

Sign-in still goes through Microsoft and the `OWNER_EMAIL` gate. In Graph mode a sign-in
by a different Microsoft account (another `/me.id`) wipes the index, because Microsoft
holds the data. In standalone mode the index is the only copy, so that sign-in is refused
with `403` (`owner_mismatch`) before any token is stored, and nothing is wiped. A standalone
sign-in stores the owner's identity, which that check needs, but no Microsoft tokens.

A standalone server doesn't back up its data. Protection is the operator's backups and the
apps' export and import (section 16).

### 10.1 Repeating tasks

In Graph mode, completing a repeating task makes Microsoft create the next instance
(a new task with a new ID). The mirror picks it up through delta. In standalone mode (built)
the server does it inside the completing mutation's transaction: it marks the instance
complete, computes the next due date from the stored `recurrence` (Graph's
`patternedRecurrence` shape, kept as is), and inserts the next instance with a new
`sid`. That's also where the decisions note's "real completion date and history for
recurring tasks" gets built, since each completed instance stays a row.

### 10.2 Attachment storage

The blob store (section 4.9) is the `BlobStore` port in `ports.ts`: R2 on Cloudflare.
While Graph is the source it holds a copy of each attachment downloaded or uploaded
through this server (section 4.6). Before the switch, a migration copies every
remaining attachment's bytes into it, after which it is the only copy. The Node host's
blob store is a directory (`BLOB_DIR`, `docs/NODE-HOSTING.md`).

In standalone mode the blob store holds the only copy of every attachment. The server stores
the bytes before it writes the attachment's row. Without a blob store a standalone server
still runs, and these answer `attachments_unavailable`:

- `POST /api/v1/attachments` and `GET /api/v1/attachments/{sid}`, with `501`;
- the connector's `/upload` and `/download` links, with `501`;
- the MCP tools `create_upload_link`, `get_attachment`, `mint_download_link` and
  `remove_attachment`.

Uploads are refused, so no attachment row exists and `attachment.delete` is `rejected`
with `unknown_attachment`. `capabilities.attachment_download`, `attachment_upload`,
`attachment_cache` and `theme_images` are `false`.

### 10.3 IDs for new items

The `sid` is the app's ID in both modes (section 2). In standalone mode it is also the row
key: a list, task, step, link or attachment created in standalone mode uses its `sid` as its
primary key (`list_id`, `task_id`, `item_id` and so on), and its `entity_map.graph_id`
holds the same value. No Microsoft ID ever exists for such a row. Every trigger, join
and feed query works unchanged, and the row is no different from a Graph-mode row in
`app_owned`.

A row that came from Graph mode keeps its Graph ID as its key, and standalone ops act on it
the same way. A create never overwrites an existing entity that holds its `sid`; the
standalone op refuses it with `sid_in_use`.

### 10.4 List groups and sidebar order

**Built in Graph mode.** Graph exposes neither groups nor sidebar order. Substrate does
(see the spike results), so the server mirrors them from Substrate and serves them in
the change feed. The app changes a list's theme and group with `list.update` and its
position with `list.reorder` (section 5.2), and creates, renames, moves and deletes
groups with the `list_group` ops. Each writes the folder or group in Substrate, and the
server stores it as Substrate returns it, so the change is in the feed at once. A
group's `position` is among the top-level lists and the other groups, like a top-level
list's; the reference is a list or a group sid.

Observed on the test account (2026-11-25): Substrate accepted `ThemeColor`,
`ThemeBackground`, `ParentFolderGroupId` (a group's `Id`, or `null` to ungroup) and
`OrderDateTime` in one `PATCH taskfolders/{id}`, and returned the whole folder. It
ignored `null` for a theme value and stored `""` as given. It keeps a list's
`OrderDateTime` to the whole second (groups keep milliseconds), so the server writes
whole seconds and refuses a move with `order_precision_exhausted` when no whole second
lies between the neighbors. Moving a list into a group
through Substrate leaves its `OrderDateTime` unchanged, unlike a drag in To Do, which
gives it a new one; send a `list.reorder` after the `list.update` to place it.
`POST foldergroups` with `Name` and `OrderDateTime` made a group with both, and `PATCH
foldergroups/{id}` changed either. `DELETE foldergroups/{id}` deleted an empty group
and refused one that still held a list with a 400, so `list_group.delete` moves the
lists out first, reading the group's lists from Substrate rather than the mirror, which
can lag a move made in To Do. A list moved out keeps its `OrderDateTime` and lands
among the top-level lists by it. A rename made in To Do carries no field clock, so a
queued `list_group.update` older than it still applies.

**What the server reads.** One read is two Substrate GETs:

- `GET {substrate}/todob2/api/v1/taskfolders?$select=Id,OrderDateTime,ParentFolderGroupId,ThemeColor,ThemeBackground`.
  If Substrate refuses the `$select` with a 400, the server asks again without it.
- `GET {substrate}/todob2/api/v1/foldergroups`. Each group has `Id`, `Name` and
  `OrderDateTime`.

Both follow `@odata.nextLink` for up to 10 pages. The server stores a read only when
it is complete: a collection longer than 10 pages, a response without a `value`
array, or one item that doesn't parse fails the whole read, so a malformed answer
can't delete groups. An `OrderDateTime` sent as a `{ DateTime, TimeZone }` object is
stored as one ISO string. If a folder names a group that the group read didn't
return, the server keeps every stored group for that read rather than delete one
still in use. The server matches each folder to
a list by `Id`, which it expects to equal the Graph list ID.

**What it stores** (migration v12): on each `lists` row, `group_id` (the group's
Substrate `Id`), `order_datetime`, `theme_color` and `theme_background`; and a
`list_groups` table (`group_id`, `name`, `order_datetime`). Triggers log a changed
list, and log each group as a `list_group` entity with its own `sid` and deletion
record, the same way lists are logged (section 3.2). Excluded lists get their
appearance stored too; the feed leaves them out as before (section 1.2).

**What the feed sends** (section 4.2):

| Field | Meaning |
|---|---|
| list `group_id` | The group's `sid`, or `null`. |
| list `sort_key`, group `sort_key` | `OrderDateTime`, in the one order form (section 4.10). `null` for the default list. |
| list `theme.color`, `theme.background` | `ThemeColor` and `ThemeBackground` exactly as Substrate sends them. A value that isn't a string is sent as its JSON. |

Observed on a live account (2026-11-24): both theme values are preset names, for
example `"color": "blue"` and `"background": "mountain"`. The app maps each name to its
own color or image, and treats a name it doesn't know as "no theme".

**Sidebar order.** A later `sort_key` is nearer the top, the same direction as tasks.
Groups and top-level lists share one ordering, and lists inside a group are ordered the
same way within it. The default list (`sort_key` `null`) isn't part of this order: To Do
shows it at the top with the smart lists. Confirmed on 2026-11-24 against the To Do web
sidebar of a test account: a group keyed `…45:49.248Z` sat above a group keyed
`…45:45.623Z`, which sat above a list keyed 2026-05-19.

The full set of theme names isn't known yet.

Collapsed or expanded state isn't stored by Microsoft. The app keeps it locally.

**When the server reads.** On a calm sync cycle (no baseline still paging), when
either is true:

- a list has never been read: a new list, or every list after migration v12;
- the last successful read is at least `DELTA_SYNC_INTERVAL_MIN` old.

Moving a list or changing its theme doesn't change the list in Graph's roster delta,
so the interval is what picks those changes up. A read costs two subrequests, plus a
token mint when the cached Exchange Online token has expired.

**Without Substrate.** When `ENABLE_MY_DAY` is off, or Microsoft refuses the Exchange
Online scope, the server makes no read: the columns stay `null` and
`capabilities.list_appearance` is `false`. A 403 from Substrate on either read turns
off only list appearance for that identity (until the object restarts), and
`list_appearance` becomes `false`; My Day and step order keep working. Any other failure,
including a 429, which the read doesn't retry, keeps the stored values, is recorded in
`sync_state` (`meta:appearance`), and backs off: the next read waits one sync
interval, then twice that after each further failure, up to 6 hours. A read that
overlaps an owner change writes nothing. A failed read never fails the sync cycle.

**After the switch** (`SYNC_SOURCE=standalone`), groups, order and theme become app-owned:
the same columns and entities, written by the app's mutations.

---

## 11. What stays unchanged

- **MCP tools.** Same names, inputs, outputs and Graph IDs. The `ops/` extraction
  changes where the code lives, not what it does; the existing tests in `workers/server/test/` and
  `workers/server/test-node/` run unchanged before and after.
- **Node/Docker host.** Gets the same features through ports. New dependency: `ws`.
- **Webhooks and delta sync.** Same triggers and budgets. Changes: hot lists sync
  first (section 7.2), and `resync`/410 use mark and sweep (section 3.3).
- **Single owner.** Every new route goes through the existing grant check.
  Sharing with other users is designed in section 17; the parts that must exist
  from the start are built with the change log.

---

## 12. Build order

Each step is one PR with tests on both hosts (`workers/server/test/` for the Workers pool, `workers/server/test-node/`
for Node). Nothing ships until this document is approved.

1. **Spike** (done; results at the end of this document).
2. **Foundations from the review:** a `transaction(fn)` port on both hosts; one
   atomic `IndexCore.moveTask`; the delta-overwrite guard; the switch to immutable task
   IDs, re-baselined, with subscriptions recreated (section 18.2). Lands before v4 so
   the change log starts on immutable IDs.
3. **Migration v4:** `entity_map`, `sync_log` (with `list_sid`), triggers,
   `field_clock`, mark-and-sweep for `resync`/410, and `Props.principal` on new grants
   (section 15.2). No API yet; tests assert log rows for every writer.
4. **Mirror completeness:** body columns, `linked_resources`, `attachments`, step
   order, the generalized sub-resource scan with backfill mode, the per-list sync
   setting (section 1.2; was the `archive` list policy).
5. **`ops/` extraction** from `register-tools.ts`, plus the single mutation queue in
   `IndexCore` (section 18.4). MCP behavior unchanged.
6. **Router and auth:** `/api/v1` mount on both hosts, role-based resources (section
   18.1), the Access
   sign-in path, `GET /sync/info`, `GET /sync/changes` with `scope`, `GET /tasks/{sid}`, `GET /search`.
7. **`POST /sync/mutations`** with idempotency and field clocks.
8. **WebSocket push** on both hosts, plus hot-list-first sync.
9. **End-to-end check:** a script holds a WebSocket to the deployed Worker, I edit a
   task in Microsoft To Do, and the script reports the time from the webhook log line to
   the `changed` message, then confirms `/sync/changes` returns the edit.

---

## 13. Decisions from review

Answered 2026-11-23:

1. **Unmirrored lists** are kept, shown only in an archive area of the app. Superseded
   2026-11-24 by the per-list sync setting (section 1.2).
2. **History on devices** is a per-device preference: the Mac keeps everything by
   default, the iPhone keeps open and recently completed tasks (section 4.5). The server
   still backfills every task's steps, links and attachment metadata, open tasks first,
   so the Mac's full copy and on-demand fetches work. Attachment bytes download ahead
   of time only for open tasks.
3. **Workers plan** is paid: mutation batches go up to 100.
4. **Sign-in** uses the `https` callback; the app targets current OS releases.
   Cloudflare Access stays in front of the app's paths, and passkey sign-in through
   Entra replaces Access's emailed codes (section 8.1).

Nothing is open. The items marked **To verify** above are checks for the build, not
decisions.

---

## 14. Multiple accounts

The app will hold more than one account at once — for example a work and a personal
To Do — each backed by its **own deployment of this server** on its own Cloudflare
account. It shows them together, the way Outlook's unified inbox does, while keeping
each account's data separate. Microsoft To Do on iOS could switch between two
accounts, but only one at a time, and each switch meant a slow full re-sync; macOS
couldn't do it at all. Here every account stays synced all the time, so there is
nothing to switch.

### 14.1 The server stays single-owner

Nothing in sections 1 to 13 changes. Each deployment serves one owner, and the app
talks to several deployments. The server needs only two additions, both small enough
to build now:

- **`GET /api/v1/sync/info`** returns what the app needs to set up and label an
  account:

  ```json
  {
    "server_id": "c1b0…",
    "cursor": "k3v9.18452",
    "account": { "name": "David (work)", "email_hint": "d…@…" },
    "version": "0.18.0",
    "capabilities": { "my_day": true, "my_day_due_today": true,
                      "step_order": true, "sub_resources": true,
                      "list_appearance": true, "list_appearance_write": true,
                      "attachment_download": true, "attachment_upload": true,
                      "attachment_cache": true, "theme_images": true,
                      "html_body": true, "push": "websocket",
                      "source": "graph", "adapters": true },
    "link_rules_rev": "9f2c4e01a7b3d5e6",
    "timezone": "America/New_York",
    "adapters": [{ "id": "example", "name": "Example", "icon": "star",
                   "state": "active", "synced_fields": ["title", "due"], "problem": null }]
  }
  ```

  `server_id` is a random ID created once and stored in DO storage. It never changes,
  unlike the cursor epoch, which changes on an identity reset. The app keys the
  account's local data by it, so re-adding the same server is recognized.
  `cursor` is the change feed's current position (section 3), the same form a pull
  returns. `timezone` is the owner's `TIMEZONE`, an IANA name (`UTC` when the server
  has none set): the zone of the feed's bare dates, and the zone a client uses for
  "today" (section 4.10). The anonymous `/sync/info` probe carries neither.
  `capabilities` tells the app what this server supports: a deployment without the
  Exchange Online scope has no My Day, no step order and no list appearance
  (`my_day_due_today`: `myday.reorder` takes open tasks due today and `myday.remove`
  takes `postponed_day`, section 5.2; `list_appearance`: sidebar groups, order and theme in the feed, section 10.4;
  `list_appearance_write`: changing them, section 5.2; `html_body`: `task.create` and
  `task.update` take a body of type `html`, section 5.2), and a deployment whose
  Microsoft account can't receive Graph change notifications has slower push. The
  app hides or degrades features per account instead of assuming every server is the
  same.

  `source` is `"graph"` (Microsoft To Do is the source of truth) or `"standalone"` (the
  server's index is, section 10). A standalone server reports `my_day`, `my_day_due_today`,
  `step_order`, `sub_resources`, `list_appearance` and `list_appearance_write` as
  `true`, because it stores all of them itself. `attachment_download`,
  `attachment_upload`, `attachment_cache` and `theme_images` are `true` only when it
  has a blob store (section 10.2). Clients use `source` to hide Microsoft-only features.

  `capabilities.adapters` is `true` when the server has adapters configured, and
  `adapters` lists them with their state (section 5.8).
- **Sign-in that works for any server:** dynamic client registration and one shared
  callback domain (section 8). With a built-in `client_id` and per-server callbacks,
  adding a second server would need an app release.

**Personal Microsoft accounts** (outlook.com) are not expected to work as a back end
today: the owner gate and tenant handling were written for a work tenant, and Graph
doesn't send To Do change notifications for personal accounts. Section 15 separates
who may sign in from where the data comes from, which is the change that would make
such a deployment possible later.

### 14.2 What the app must get right from the start

These are cheap on day one and expensive to retrofit, so the first app version builds
them even with one account:

- **One local database file per account**, named by `server_id`. Removing an account
  deletes its file; nothing is left behind in a shared table. Unified views query
  across files with SQLite `ATTACH`, which allows up to 10 attached databases by
  default.
- **Every local key includes the account.** `sid`s are random UUIDs and won't collide
  across servers, but view state, selection, queued edits and notifications are keyed
  by `(server_id, sid)`, so nothing in the app assumes one server.
- **One sync engine per account:** its own cursor, mutation queue, WebSocket, OAuth
  tokens and Access token in the Keychain. A slow or signed-out account never blocks
  another.
- **The account is a field of every entity in the view model,** even when only one
  account exists, so a row can show an account color or badge later without a model
  change.

### 14.3 What can wait

- **Unified views** — My Day, Important, Planned and search across accounts. Built on
  the `ATTACH` queries above, with each row marked by account color. Within a unified
  My Day, manual order stays per account: each server owns its own order, so the
  unified view groups by account instead of interleaving. A cross-account manual order
  would need storage that belongs to no server; the doc records it as possible later,
  not designed here.
- **Moving a task between accounts.** No server can do this atomically, because the
  two accounts don't share a back end. The app would create the task in the
  destination, confirm it, then delete it from the source, and tell the user that the
  task's history doesn't move with it.
- **Account management UI** — add, rename, color, reorder and remove accounts.

With 14.1 and 14.2 in place, adding these later is UI work only.

---

## 15. Sign-in providers beyond Microsoft

Today one Microsoft sign-in does two jobs at once:

- **Identity:** it decides who the owner is (`isOwner()` against `OWNER_EMAIL` and
  `OWNER_OBJECT_ID`).
- **Data access:** the same authorization returns the Graph and Substrate tokens the
  server uses to read and write To Do.

After Graph is gone the second job disappears, and the server still needs the first.
So the design separates them:

- **An identity provider** answers "who is signing in". It is the upstream of this
  server's OAuth flow (`beginUpstream` / `finishUpstream` in
  `workers/server/src/hosts/shared/auth-handler.ts`, which today always goes to Microsoft).
- **A data source** answers "where do tasks come from". Graph is the only one built
  (`SYNC_SOURCE=graph`); `standalone` comes later (section 10). Connecting Graph remains a
  Microsoft authorization, but it becomes a connection the owner makes, not the
  sign-in itself.

### 15.1 One mechanism: OpenID Connect

Every identity provider worth supporting speaks OpenID Connect, so the server
implements one generic OIDC upstream (authorization code with PKCE, ID token
validated against the provider's published keys) instead of one integration per
vendor:

| Provider | How it fits |
|---|---|
| Microsoft Entra ID | Today's provider, expressed as OIDC. Passkeys from 1Password already work. |
| Cloudflare Access, as an OIDC provider ("Access for SaaS") | Access issues the ID token, and behind it any login method Access offers: Entra, Google, GitHub, one-time PIN. One Access configuration can then gate the API (section 8.1) and supply identity. |
| A self-hosted provider (Pocket ID, Authentik, Keycloak) | For deployments without Cloudflare or Microsoft (section 16). Pocket ID is built around passkeys. |
| Google, Apple | Possible through the same OIDC code; no need identified. |

Microsoft keeps one extra step in Graph mode: after OIDC sign-in, the server also
needs delegated Graph and Exchange tokens. When the identity provider *is* Entra, one
authorization yields both, as it does today. When it isn't, the owner connects
Microsoft separately once, from a settings page.

### 15.2 The owner is an issuer and subject, not an email

`Props.user` in each grant holds an email today, and `isOwner()` already had to learn
that an email alone can't be trusted (`/me.mail` is admin-settable; the UPN check plus
`OWNER_OBJECT_ID` closed that). With several providers, the rule becomes general:

- A principal is the pair **(issuer, subject)** from the validated ID token. The
  subject is the provider's stable, non-reassignable user ID.
- The owner is configured as one such pair (or bootstrapped from an email on first
  sign-in, then pinned to the pair, the way `OWNER_OBJECT_ID` pins the Microsoft
  account today).
- Email is display data only. It never decides access.
- Grants carry the principal pair from the start (`Props.principal`), so adding a
  second provider later doesn't invalidate existing grants or the MCP connectors.

**Built now:** `Props.principal` alongside `Props.user`, set from the Microsoft sign-in
(issuer `https://login.microsoftonline.com/<tenant>/v2.0`, subject = the object ID).
**Built later:** the generic OIDC upstream and the provider setting.

---

## 16. Running without Cloudflare

The Node host (`workers/server/src/hosts/node`, `docs/NODE-HOSTING.md`) already runs the MCP server
with no Cloudflare services. Everything in this document is designed to work there
too:

| Piece | Cloudflare host | Node host |
|---|---|---|
| Change log, cursor, sync endpoints | Durable Object SQLite | The same code over the SQLite file |
| Push | Hibernating WebSockets in `TodoIndex` | `ws` on the HTTP server (section 7.3) |
| Attachment storage after Graph | R2 | A directory (`BlobStore` port, section 10.2) |
| Edge gate | Cloudflare Access (section 8.1) | Optional: Cloudflare Tunnel plus Access in front of the Node host, a VPN such as Tailscale, or none |
| Identity | Microsoft, or Access as OIDC | Microsoft, or any OIDC provider (section 15) |
| Background push to phones (later) | APNs from the Worker | APNs from Node; the same ES256 signing |

Three consequences for the design:

- **The edge gate is per account, and the app detects it.** The app requests
  `GET /api/v1/sync/info` before signing in. If the answer is a redirect to a
  `cloudflareaccess.com` login, Access is in front and the app runs the Access step of
  section 8.1; if it's the JSON response, there's no edge gate. Nothing about Access is
  hard-coded into the app's notion of an account.
- **Reverse proxies must pass WebSocket upgrades.** A Node deployment behind nginx,
  Caddy or Traefik needs the upgrade headers forwarded for `/api/v1/sync/socket`.
  `NODE-HOSTING.md` gets the snippet when push ships.
- **Backups become the operator's job once the server is primary storage.** On
  Cloudflare, Durable Objects SQLite point-in-time recovery is the platform's recovery
  for the index; the R2 bucket is the operator's to protect. A Node server in
  `SYNC_SOURCE=standalone` keeps daily copies of its database beside it (`BACKUP_KEEP`,
  default 7; `NODE-HOSTING.md`), which the operator copies elsewhere along with
  `BLOB_DIR`; with `BACKUP_KEEP=0` it logs `standalone_mode_no_backup` at startup. The
  apps' export and import is the other protection. In Graph mode none of this matters,
  since Microsoft holds the data.

---

## 17. Sharing with other users

Microsoft To Do lets the owner of a list share it with specific people, who can then
read and edit its tasks. This isn't built now, but the design must not rule it out.

### 17.1 Topology: several users on one deployment

Two models were considered:

- **Federation:** each person runs their own server, and servers exchange shared
  lists. Every server would need to trust other servers, resolve conflicts between
  two copies, and handle one side going away. Too much machinery for the need.
- **Several users on one deployment (recommended):** a deployment admits more than
  one principal (section 15.2). A shared list is stored once, in that deployment, and
  each member syncs it like their own lists. This is what To Do does inside
  Microsoft's service.

With the second model, "the server is single-owner" becomes "the server has one
administrator and an allowlist of principals". The `OWNER_EMAIL` gate becomes the
first entry on that allowlist. The singleton `TodoIndex` can hold several users' data
for the scale that matters here — a family or a small team. Splitting into one Durable
Object per user is possible later but isn't required by anything above.

To share across deployments — for example, the work server and someone else's — a
person is added to the deployment that owns the list, and their app adds it as an
extra account (section 14). No federation needed.

### 17.2 Data model

- **The unit of sharing is the list.** Tasks, steps, links and attachments belong to
  exactly one list and inherit its access.
- `list_members(list_sid, principal, role, added_ms)`, with roles `owner` and
  `editor`. Every list has exactly one owner.
- Each user's private data stays per user: My Day membership and order, and possibly
  list order in the sidebar. To Do shows a shared task in My Day for whoever added it,
  not for every member. So the My Day fields move from the task row to a per-principal
  table when sharing is built: `my_day(principal, task_sid, committed_day,
  committed_order, postponed_day)`.

### 17.3 What must exist from the start

These are cheap in migration v4 and expensive to retrofit, so they're built now:

- **Every `sync_log` row records its list.** A new `list_sid` column, filled by the
  triggers (a task's own list; a step's task's list). Serving a filtered feed — "only
  lists this principal can see" — is then an indexed condition, the same kind of
  filter as the per-device scope in section 4.5.
- **Every applied mutation records its principal.** `applied_mutations.principal`,
  from `Props.principal`. This is also the "edited by" data a shared list shows.
- **The feed already tolerates filtering.** Section 4.5 established that a filtered
  feed over the shared log stays correct as long as the client prunes what leaves its
  view. Losing access to a list is the one case the client can't detect on its own,
  so removing a member writes a deletion record for that list into the removed
  member's view, and the client deletes the list and everything in it.

### 17.4 What changes when sharing is built

- The grant check admits any allowlisted principal, not only the owner.
- `/sync/changes` filters by membership; the WebSocket announces a change only to
  sockets whose principal can see the list it touched, so one member can't watch
  another's private lists change.
- The MCP tools take the calling principal into account. Today every MCP call is the
  owner's.
- In Graph mode, sharing stays Microsoft's: lists shared through To Do already appear
  in the mirror with `is_shared` set. Lists other people share *with* the owner belong
  to those people's Microsoft accounts, so they disappear when Graph is turned off
  unless they are copied first. The switch to standalone mode lists them so the owner can
  decide.

---

## Revisions

- 2026-12-03: sections 4.2, 4.3, 5.2 and 5.7: tasks carry `source` (an adapter's
  ownership and comments); an adapter's own filtered feed and its scope 410; an owned
  task's To Do note holds the comments below a separator that the server cuts on read.
- 2026-11-28: section 4.10: every order value (`order`, `committed_order`, a step's `order`,
  `sort_key`) has one form, seven fractional digits and `Z`, so text order is time order.
  Section 10.4 no longer asks clients to parse `sort_key` as an instant.
- 2026-11-28: local mode renamed standalone mode (`SYNC_SOURCE=standalone`, `capabilities.source: "standalone"`, `unavailable_in_standalone_mode`), so it isn't confused with the apps' local-only mode.
- 2026-11-28: sections 5.2, 10, 10.1 to 10.3, 14.1 and 16: standalone mode is built.
  `SYNC_SOURCE` is stored once in the index; a mismatch fails `/health` with
  `sync_source_mismatch`. A standalone row's key is its `sid`. `capabilities.source` can be
  `"standalone"`, with the standalone capability values. New reasons `attachments_unavailable`
  and `unavailable_in_standalone_mode`. In standalone mode a sign-in by another Microsoft account
  is refused with `owner_mismatch` instead of wiping the index.
- 2026-11-27: section 4.10: a client may leave out the sidebar count for `completed`,
  as the Apple apps do.
- 2026-11-27: section 14.1: the authenticated `/sync/info` returns `timezone`, the owner's
  `TIMEZONE`, which section 4.10's "today" uses; its existing `cursor` field is documented.
  Section 4.2 states that `my_day.committed_day` is To Do's calendar date, unconverted.
- 2026-11-27: section 4.10 added: the smart-list and local-search rules every client follows,
  taken from the Apple app, so each app and the web UI show the same lists.
- 2026-11-27: section 6: completing a task without `completed_at` is stamped with the
  owner's local date, and a completion date Graph ignored is sent once more.
- 2026-11-27: section 4.6: the Claude connector's attachment reads and uploads use the
  same blob store copy as the app's downloads.
- 2026-11-26: sections 4.6, 4.8, 4.9, 5.2 and 5.6: a blob store (R2). Attachment
  downloads are kept in it; `POST /api/v1/attachments` uploads a file and
  `attachment.delete` removes one. Theme images (`POST`/`GET /api/v1/theme-images`, the
  `theme_image` kind), a list's `image_id`, and smart-list themes in the
  `app_settings` entity with `settings.update`; `image_style` on lists and smart-list
  themes. New capabilities `attachment_cache`,
  `attachment_upload` and `theme_images`.
- 2026-11-25: section 7.1: `changed` messages are coalesced: one at once, then at most
  one per 3 seconds while changes keep coming. Measured on the test server, a
  `task.create` went from three messages to two.
- 2026-11-25: sections 5.2 and 10.4: `list_group.create`, `list_group.update`,
  `list_group.reorder` and `list_group.delete`; groups are no longer read-only.
- 2026-11-25: sections 5.2 and 10.4: `list.update` takes `theme` and `group_id`, and
  `list.reorder` moves a list in the sidebar. New
  `capabilities.list_appearance_write` says the server accepts these edits. A theme write
  sets the color only, from the names To Do renders (`blue`, `purple` and the 14 iOS swatches).
- 2026-11-25: section 5.2: `step.reorder` gives a task's unordered steps order values in
  their shown order before the move, instead of failing with `reference_has_no_order`.
- 2026-11-25: section 4.7 added: `GET /api/v1/link-rules` and `link_rules_rev` in
  `/sync/info`, so the app can mark link-rule matches before the server makes the link.
- 2026-11-25: section 5.2's table split into one row per op, with the fields the server
  accepts. The shared rows had implied that `step.update`, `step.delete`, `link.update`
  and `link.delete` take `task_id`; the server rejects it. `myday.remove` ignores
  `position`.
- 2026-11-25: section 10.4's open question on sidebar order closed: a later
  `sort_key` is nearer the top, groups and lists sharing one ordering.
- 2026-11-24: section 10.4 built read-only. Lists in the feed carry `group_id`,
  `sort_key` and `theme`; a new `list_group` kind; `capabilities.list_appearance`.
- 2026-11-24: section 8.1 rewritten for what is built: the server-side Access check on
  `/api/v1` and `/app/signin`, the token hand-over at code redemption, the
  Apple association file, and the owner's steps to turn Access on.
- 2026-11-24: section 1.2 replaced. The `archive` sync policy and the separate list
  classification became one per-list setting (`todo` / `reference` / `excluded`), with
  `sync` on feed lists, `list.update { sync }` and `GET /api/v1/lists/excluded`.
- 2026-11-23: sections 15 to 17 added after review (sign-in providers, hosts other
  than Cloudflare, sharing). Items built now: `Props.principal`, `sync_log.list_sid`,
  `applied_mutations.principal`.

## Spike results (build step 1)

- 2026-11-23, both hosts' SQLite (`workers/server/test/sync-spike-sqlite.test.ts`,
  `workers/server/test-node/sync-spike-sqlite.test.ts`): `AUTOINCREMENT` works in Durable Object
  SQLite as run by the Workers test pool and in `node:sqlite`; a `seq` is not reused
  after the highest row is deleted; a trigger can mint a `sid` with
  `lower(hex(randomblob(16)))`; a `WHEN old.x IS NOT new.x` guard keeps marker-only
  updates out of the log. The production Durable Object hasn't run this yet; the
  migration PR's deploy is the first time it does.
- 2026-11-23, live: a task re-parented with `move_task` (Substrate) kept its
  `createdDateTime` exactly (`2026-11-23T23:28:02.101119Z` before and after) while its
  ID changed. The move matcher in section 2 can key on it. Moves made in the To Do app
  use the same Substrate re-parent (see `reparentTask`), so I expect the same result
  there; the end-to-end test in step 8 confirms it.
- 2026-11-23, live on the secondary test deployment, with a
  temporary token-gated probe from the unmerged `scratch/sync-probe` branch:
  - **Immutable IDs work for To Do tasks.** With `Prefer: IdType="ImmutableId"`,
    Graph returns task IDs in a different form (`AAkAL…`). A task created, re-parented
    through Substrate, and read back kept the same immutable ID, while its plain ID
    changed. The old immutable ID still resolved after the move.
  - `…/tasks/delta` honors the header (every row came back as an immutable ID). List
    IDs are unaffected by the header, and lists never change ID anyway.
  - Substrate accepts an immutable task ID (`GET …/taskfolders/{list}/tasks/{immutable}`
    returned 200), and `POST /me/translateExchangeIds` converts between the two forms.
  - **Sidebar order and list groups exist in Substrate.** Each folder in
    `GET …/taskfolders` carries `OrderDateTime` (sidebar position, null for the
    default list) and `ParentFolderGroupId`, plus `ThemeColor` and `ThemeBackground`.
    `GET …/foldergroups` exists and returns a delta link; the test account has no
    groups, so the group object's fields are still unseen. (`taskgroups` and
    `taskfoldergroups` return "Endpoint not supported".)
  - Graph's `/me/todo/lists` and `…/tasks` reject `$select` with `ParseUri` errors.
- 2026-11-23, after David created two list groups in the test account and
  moved one list into one of them: a group record from `GET …/foldergroups` has exactly
  `Id`, `Name` and `OrderDateTime`. The grouped list's `ParentFolderGroupId` equals the
  group's `Id`, and moving the list into the group gave it a new `OrderDateTime`; its
  Graph list ID did not change. Groups and ungrouped lists both carry `OrderDateTime`,
  so I read the sidebar as one ordering across both (to confirm with a reorder test).
  No collapsed or expanded state is stored server-side; the app keeps that locally.
  Section 10.4 can therefore mirror groups read-only in Graph mode instead of making
  them app-owned.
- 2026-11-23, SV: re-parenting **by immutable ID** works. Substrate moved the task and
  confirmed the destination, the immutable ID resolved in the destination list
  afterward, and the test task was deleted. Two details for the ID switch: Substrate's
  response carries the task's new **plain** ID (`AAMk…`), so code that re-keys from
  `reparentTask`'s returned `Id` (today's `move_task`) must stop doing that; and a
  Graph GET of the immutable ID under the **old** list returns `400`, not `404`.

---

## 18. Revisions from the Fable review (2026-11-23)

An independent review (Claude Fable, reading the code) found these. Each changes the
design above; where an earlier section said otherwise, this section wins.

### 18.1 Auth: audience binding, not a scope
Section 8 is corrected in place. The library binds each token to one resource, so the
app and the MCP connectors get separate resources and the `sync` scope is dropped. It
would have been weak anyway: `scopesSupported` is unset and the authorization handler
grants whatever scopes a client asks for (`auth-handler.ts`). The existing `/mcp`
grants must be shown to survive the switch to the role-based provider before it ships.

### 18.2 Immutable task IDs: how to switch safely
- **Substrate returns plain IDs.** The My Day scan writes by Substrate's `t.Id`
  (`index-core.ts`, `#runMyDayScanBatch`), and `move_task` re-keys from the
  re-parent response's `Id`. Against an immutable-keyed mirror the first would
  silently write nothing (My Day empties) and the second would add a duplicate row.
  Fix: translate at the Substrate boundary (batch `translateExchangeIds` per scanned
  folder, or send the `Prefer` header to Substrate if it honors it — untested), and
  make a move an atomic `IndexCore.moveTask` that changes `list_id` and ignores the
  returned ID.
- **Step reorder** matches Substrate `Subtasks[].Id` to Graph checklist item IDs.
  Untested: whether checklist item, linked resource and attachment IDs change form
  under the header. Test before switching.
- **Migration:** its own step, before v4 creates the triggers. Drop task rows and every
  `tasks:*` delta link, re-baseline with the header (a delta link issued without it may
  keep returning plain IDs — untested), and recreate Graph subscriptions with the
  header so a notification's `resourceId` matches the mirror (inference: today's
  subscriptions send plain IDs). Run it before the sub-resource backfill, because a
  re-baseline currently nulls every task's backfill marker.
- **MCP callers holding plain IDs:** on a mirror miss, translate once at the tool
  boundary. `previous_task_id` stays in `move_task`'s output and now equals `task_id`.
- **Errors:** a task looked up under a list it has left now returns `400`, not `404`.
  `#recheckSource` already treats that as "unknown → treat as moved" (safe); the
  `task_not_found` mapping needs the inner error code, and the list should be resolved
  from the mirror by task ID.
- **Test:** which ID a completed recurring instance keeps.

### 18.3 The task is the unit of sync
With per-device scope (section 4.5) and later sharing, a step logged separately from its
task can sit below the cursor while its task is out of scope, and never arrive when the
task comes back. So steps, links and attachment metadata are embedded in the task entity
(section 4.2 example is updated), and a change to any of them bumps the parent task's log
row. This also removes the parent-before-child rule in section 4.3 for those kinds; lists
remain separate entities. `entity_map` still gives each child a `sid` so edits can name
it.

### 18.4 Serializing writes
Every Graph call yields the Durable Object's input gate, so a retried batch, a second
device or an MCP tool can interleave with a running batch. One write queue in
`IndexCore` (modelled on `#refreshChain`) carries sync mutations and MCP writes alike. A
`pending` idempotency row gets a lease: a retry that finds a live lease waits or returns
`skipped`; an expired lease is re-checked before re-running. Batches are capped at 25 with
a time budget (section 5.1).

### 18.5 Atomicity and stale writes
- **A `transaction(fn)` port** on both hosts. `SqlDb` has only `exec`, and the Node host
  autocommits each statement, so "the same transaction" in section 5.4 had no mechanism.
- **Delta can't overwrite a newer write-through.** A delta page fetched before a
  write-through lands would revert it, and the feed and `field_clock` would record the
  old value. The delta upsert is guarded by `excluded.modified_at >= tasks.modified_at`.
- **Create adoption by title and time is ambiguous**, and doesn't cover step or link
  creates or the copy-and-delete move. Test Graph open extensions on `todoTask` for
  stamping the `sid` at create time.
- **Replaying a completion** of a repeating task may complete the next occurrence if
  the ID moves with it. Test before treating updates as safe to repeat.

### 18.6 Change-log details
- The `sid` mint and the log write go in **one trigger** with two statements; SQLite
  doesn't guarantee the order of separate triggers on the same event.
- `replaceChecklistItems` deletes and re-inserts every step on each scan; it changes
  to a diff, so unchanged steps log nothing.
- `deleteList` leaves the list's steps behind; it cascades to them.
- **Mark and sweep:** rows written through during a multi-cycle baseline carry the
  baseline's generation so the sweep keeps them. The roster-level 410 (which today drops
  every task) gets its own handling. The backfill marker is nulled only when a task's
  `modified_at` changed, so a re-baseline doesn't re-run the whole backfill.
- **Restores:** a cursor whose `seq` is above the current maximum gets `410`, and the
  restore runbook rotates the epoch. With scope filtering, the returned cursor is the
  last `seq` scanned, not the last one sent.

### 18.7 Security
- `GET /sync/info` before sign-in returns only what sign-in needs (that the server
  exists, its `server_id`, and whether Access is in front); name, email hint and
  version need a token. Built: the probe answers `{ server_id }` only, and when Access is
  configured the probe is behind it, so the Access redirect is the "Access is in front"
  answer (sections 8.1 and 16).
- The Access token is not put in a redirect URL. The server holds it and hands it
  over at code redemption, bound to the app's exact redirect URI. Built as
  `cf_access_token` in the `authorization_code` token response (section 8.1).
- The Node WebSocket upgrade validates with the library's resource-checking validator,
  not `unwrapToken`, which checks neither audience nor scope.
- A socket is bound to its grant and epoch and has a lifetime cap, rather than being
  checked only when an announcement goes out.
- Task bodies are raw HTML, and archived flagged-email tasks hold email content. The
  app renders bodies sanitized, with no remote loads.

### 18.7a Correction: production mirrors flagged email
Sections 1 and 1.2 describe `flaggedEmails` as not mirrored. That's the default, but
this deployment opts in (`sync_flagged_emails`), and on 2026-11-24 production held
about 12,000 tasks, roughly 9,000 of them in Flagged Emails. Two consequences:
- **The sub-resource backfill is about five times the section 1.1 estimate** if it
  covers flagged email. Flagged-email tasks carry a linked resource (the message link)
  and rarely steps. Proposal: when the list is `reference`, backfill only its open tasks,
  and fetch a completed one's sub-resources on demand (`GET /api/v1/tasks/{sid}`).
- **The iPhone's `active` scope** includes every open flagged email. How many are open
  is unmeasured; a `query_tasks` count on that list answers it before the app is built.

### 18.7b Open question: what happens to flagged email (2026-11-24)
The Flagged Emails list is To Do's view of Outlook message flags. Once Graph's To Do
API is off, the mirrored copy goes stale, and only a mail integration can keep it
current. Two options, undecided:
1. **Drop it at the switch.** Keep at most a read-only snapshot; the app stops showing
   flagged email.
2. **A separate mail source.** Read flags from Graph mail (`message.flag`: status,
   start, due, completed), keep them current with mail change notifications, and set or
   clear a flag with `PATCH /me/messages/{id}`. Graph's mail API doesn't depend on To
   Do, so this survives the retirement. Cost: it needs `Mail.Read` to read flags and
   `Mail.ReadWrite` to change them — read and write access to the whole mailbox, since
   Graph has no flag-only permission. It would also give the MCP tools email-flag
   abilities none of the current connectors have.

If built, it may live in a **separate Worker** with its own Entra app registration
(David, 2026-11-24). That keeps the mailbox-wide token out of the task server and out of
its MCP connectors; the task server would consume it as one more source.

Until decided: keep mirroring through To Do, set the list to `reference`, and don't
backfill its sub-resources. Design the app's flagged-email area as one more source
behind the same feed, so either option fits without app changes.

### 18.8 Later
- Expose the `sid` in MCP outputs and accept either ID form now, so the after-Graph
  switch doesn't change MCP IDs a second time. Write the switch as a one-way procedure:
  final drain, subscription teardown, snapshot.
- Sharing needs a per-list deletion record: one compacted row can't tell a member of
  list A that a task moved to list B, which they can't see.
- Measure the one-GET `$expand=checklistItems,linkedResources` and Substrate step-order
  cost, and throttling, before raising the backfill budget.

