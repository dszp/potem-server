# Adapters

An adapter keeps tasks in the server in step with another service. The first adapter is
Ninety: it brings your Ninety to-dos, rocks and milestones into Potem as tasks, and, only when
you allow it, sends some edits back. This guide is for the person who runs the server. The wire
contract for app developers is [SYNC-API.md](SYNC-API.md) sections 5.7 and 5.8.

With `ADAPTERS` empty the server behaves as if adapters did not exist.

## How it fits together

The adapter is a separate client of the server. It signs in with a credential of its own
(`pad_…`), not your OAuth token, and the server accepts that credential only on a second entry
that the public internet cannot reach. The public `/api/v1` answers any `pad_` credential with
401, so a leaked credential is useless from outside.

- **Cloudflare.** The adapter is its own Worker (`workers/adapter-ninety`). It has no public
  address and no `fetch` handler. The server reaches it through a service binding to its
  `NinetyRelay` entrypoint; the adapter reaches the server through a service binding to the
  server's `AdapterApi` entrypoint.
- **Node.** The adapter runs inside the server process and calls the server in process. See
  [NODE-HOSTING.md](NODE-HOSTING.md#adapters).

The apps manage the adapter through the server: the server relays your settings and actions to
the adapter and returns its answer.

## Configure `ADAPTERS`

Set `ADAPTERS` on the server to a JSON array with one object per adapter. Every object has
exactly these four keys, all non-empty strings:

| Key | Meaning |
| --- | --- |
| `id` | Lowercase letters, digits and underscores, starting with a letter, 2 to 32 characters. Use `ninety`. |
| `name` | The name the apps show, and the text you type to confirm a removal. |
| `icon` | The icon key. The web app does not read it: it picks the icon from the adapter's `id` (`source.adapter`), using its own icon for `ninety` and a generic plug icon for any other id. |
| `link_pattern` | A regular expression. The server accepts an adapter's link only when its URL matches. |

For Ninety:

```json
[{"id":"ninety","name":"Ninety.io","icon":"ninety","link_pattern":"^https://app\\.ninety\\.io/company/[0-9a-f]{24}/(todos|rocks)/[0-9a-f]{24}$"}]
```

The pattern covers to-do links (`/todos/`) and rock links (`/rocks/`). A milestone task links to
its rock. An invalid `ADAPTERS` does not stop the server; adapter routes answer
500 `invalid_configuration` naming the variable.

On Node, also set `ADAPTER_SEAL_KEY`; see [NODE-HOSTING.md](NODE-HOSTING.md#adapters).

`ADOPT_PATCH_EXTERNAL_ID` (default `false`) chooses how the adapter takes over an existing
task's link in Graph mode. With `false` the server deletes the link and creates it again; with
`true` it changes the link's external ID in place, and falls back to delete and create when it
doesn't find the link. Set `true` only after you have confirmed that Microsoft Graph accepts that
change (gate G1 below). In standalone mode the server always changes the link in place, and the
variable has no effect.

## Deploy on Cloudflare

Each Worker has its own deployment folder under `deployments/`. `deployment.example.jsonc` shows the
layout of each deployment file.

**The adapter Worker must be in the same Cloudflare account as the server.** Cloudflare's
service-binding documentation says the bound Worker "must be on your Cloudflare account", and
describes a service binding as a way to call another Worker "without going through a
publicly-accessible URL". The documentation does not say that a binding across accounts is
impossible, but this repository supports only one account: use the same `account_id` in both
deployment files.

**Adapter deployment file.** Use `deployment.example.jsonc` (the commented adapter example at
its end) as the template:

- `kind` is `"adapter"`.
- `workers_dev` and `preview_urls` are `false`. The tool refuses a file that sets either to
  `true`, and `check` refuses a live adapter Worker that has either on.
- No `base_url`, `custom_domains`, routes, `kv` or `r2`.
- `server_service` is the server Worker's name. It becomes the binding `SERVER`, to the server's
  `AdapterApi` entrypoint.
- Its one secret is `ADAPTER_SEAL_KEY`, at least 32 characters, in `.dev.vars` (a literal or an
  `op://` reference). Rotating it means removing the adapter and setting it up again: the
  adapter can no longer open what it stored. It doesn't fail: the settings form answers as usual
  with the token shown as not set and `secrets_unreadable: true`, the sync stops in `error`, and you
  can paste the token again (which replaces the unreadable one) or remove the adapter from the server only: the adapter itself can't remove anything it can no longer open, and answers 422 `secrets_unreadable`.

**Server deployment file.** Add `vars.ADAPTERS` and an `adapters` list, for example
`[{ "id": "ninety", "service": "<adapter worker name>" }]`. Each entry becomes a service binding
named `ADAPTER_<ID>` (`ADAPTER_NINETY`) to the entrypoint `<Id>Relay` (`NinetyRelay`; an id such
as `other_one` becomes `OtherOneRelay`). The ids in `adapters` and in `vars.ADAPTERS` must match
one for one: the tool refuses a binding that `ADAPTERS` does not list and an adapter in
`ADAPTERS` that has no binding.

**First-deploy order.** Do it in this order, so that each Worker's bindings point at something
that exists:

1. Deploy the server with `ADAPTERS` unset and no `adapters` entry. The adapter Worker's `SERVER`
   binding needs the server's `AdapterApi` entrypoint to exist, so the server comes first.
2. Deploy the adapter Worker, then run `pnpm run secrets <adapter deployment>` to set
   `ADAPTER_SEAL_KEY`.
3. Deploy the server again with `vars.ADAPTERS` and the `adapters` entry.
4. Enable the adapter from an app (below). The enable action creates the credential and gives it
   to the adapter.

Later deploys of either Worker can happen in any order.

## Microsoft To Do (Graph mode): turn on the checklist cache

In Graph mode, set `ENABLE_CHECKLIST_CACHE` to `true` before you enable the adapter. The
checklist cache is the server's per-task scan of steps, links and attachments, and it is the only
way the server learns a task's links. Without it `capabilities.sub_resources` stays `false`, the
adapter reports `sub_resources_unavailable` and creates nothing, because it could not tell whether
a to-do already has a task. With it on, wait until the backfill (the cache's first pass over
every task) has finished: `backfill.remaining` is 0 in the feed. The adapter refuses a list until
the backfill is done and that list's links are complete.

A task Graph keeps refusing counts in `backfill.failing` instead of `remaining`, so it cannot
hold the backfill open.

Standalone mode has no such requirement.

## Enable it from the apps

An app shows adapter settings only when `capabilities.adapters` in `/sync/info` is `true`, which
means `ADAPTERS` names at least one adapter. In the web app, open "<adapter name> settings" in the
sidebar; another app calls the routes in [SYNC-API.md](SYNC-API.md) section 5.8. To enable the adapter:

1. Paste your Ninety API token. Your app encrypts it on your device to a key the adapter holds, so
   the server never sees it.
2. Enter the email you sign in to Ninety with. The adapter uses it to find your Ninety user and
   checks it against your own to-dos. If the token belongs to another user or another company,
   the adapter refuses it.
3. Save. The adapter checks the token and reads the Ninety teams it can see.
4. Map your Ninety lists (personal to-dos, each team's to-dos and rocks, other teams' to-dos) to
   your Potem lists, or choose "New list…". Each team you can see in Ninety has its own row, by
   name. Leave a list unmapped to leave it out. The lists you map are the adapter's scope;
   nothing else changes it. You can change a mapping later: the next sync moves that team's
   tasks to the new list.
5. Save your settings, then choose Enable. Enable needs a saved token: without one the adapter
   answers 422 `token_missing`. After the server revokes the adapter's credential (see "Remove the
   adapter" and the revocation note below), paste a fresh token before enabling again.

The adapter checks Ninety every `poll_minutes` (5 to 1440, default 5). It imports completed
to-dos from the last `import_completed_days` days (0 to 365, default 0).

You can also Pause, Resume, Test token, Confirm deletions (below) and Remove (below).

## Staged writes

Inbound sync, Ninety into Potem, never writes to Ninety. Sending edits back is a separate
setting, `writes`, and it is off by default ("None" in the form). **Turning writes on is your decision**; no
release, default or migration turns it on for you.

| Setting | What the adapter does |
| --- | --- |
| None (off) | Sends nothing to Ninety. It makes only reads and the two paged queries. |
| Dry run | Works out what it would send and records it in the status: the last 50 planned writes, with the to-do ID and the field names only, never titles or text. It makes no write requests. |
| Fields | Sends only the fields you choose, from title, note, due date, completed, and "deleted tasks archive the to-do". |

Choosing fields needs a finished dry run first. Run a dry run, read the planned writes in the
status, then choose fields. When you add a field, the adapter sends only edits you make after
that moment. If the same field changed on both sides, Ninety wins. A task you delete in Potem
archives the to-do in Ninety, never deletes it, and only for a task the adapter owns.

Before you turn writes on in Graph mode, do gate G4 below.

## Deletions and the circuit breaker

A to-do that disappears from Ninety deletes its Potem task only when Ninety confirms the to-do
is gone or belongs to someone else. If a single pass would delete more than 5 tasks or more than
10 % of the adapter's tasks, the adapter stops and waits. The status shows the pending count;
choose Confirm deletions to allow exactly those deletions. On a small account this means you
confirm most deletions.

## Token expiry

Enter the token's expiry date in the settings. Ninety tokens expire at a time of day the settings
don't record, so the adapter treats the whole date as expired, from 00:00 UTC.

- 14, 7 and 3 days before the date, the adapter warns you with a task in the first list you
  mapped. It keeps one warning task: each new warning renames it, and reopens it if you completed
  it.
- When the date begins, the adapter stops calling Ninety but stays enabled, and the settings show
  that the token expired. Paste a new token with its new expiry date and save; syncing goes on by
  itself.
- If Ninety refuses the token (401), for example because it was revoked, the adapter stays
  enabled, shows that the token was refused, and tries it again every 6 hours. Test token tries
  it at once, and so does saving the settings. Test token answers 422 `token_refused` while Ninety
  refuses it.
- When the token works again, or a new token's date is more than 14 days away, the adapter
  completes the warning task.

While the token is on hold, deletions wait for you to confirm, or the sync can't finish within
its call limit, the apps show a bar across the main window with a link to the adapter's settings.

## Remove the adapter

Remove has three steps, and the app sends them in order:

1. **Preview.** The app asks with no `confirm` and shows what removing deletes: the tasks the
   adapter owns and the lists it created. Nothing changes.
2. **Remove.** You type the adapter's `name`, and the app sends it as `confirm`. The adapter then
   deletes those tasks and lists in batches and never calls Ninety. It keeps a task it does not
   own and any list it did not create or that still holds a task. If the server had already
   refused the adapter's credential, the answers say `credential_revoked: true` and the counts
   are 0: the server forgot the adapter or holds it under a newer credential.
3. **Remove from the server only.** Offered only when step 1 or 2 answered `adapter_unavailable`,
   `adapter_bad_response` or `secrets_unreadable` (the adapter can't open its own stored
   credential, for example after `ADAPTER_SEAL_KEY` changed, and so can't tell what it owns; it
   deletes and wipes nothing then). The app sends `confirm` with
   `server_only: true`, and the server alone deletes the adapter's credential, scope, ownership
   rows, remembered form and state. Tasks and lists stay, and the adapter's own copy of its
   settings and token is not touched. The credential no longer opens anything, and enabling
   again needs a fresh token. A plain `confirm` is only forwarded: the server never falls back to
   step 3 by itself, so a refusal, a `busy` answer or a wrong name can't delete the server's
   side of an adapter that is still there.

Each action has a time budget of 8 seconds on the adapter's side, inside the server's 10: a
`confirm` that arrives after the server has given up answers `busy` and starts nothing.

**Revoking every connection** (the `revoke_all_connections` tool) ends each adapter's credential
too: adapters that aren't `off` become `error`, the credential is deleted, and settings and
scope stay. Paste a fresh Ninety token, then enable again.

**Signing in as a different Microsoft account** wipes the server's state and tells each adapter to
forget everything it stored, its Ninety token included. The server keeps a "forget pending" mark
per adapter until the adapter confirms, retries it before each owner request and on its heartbeat,
and refuses every settings route and action for that adapter (409 `invalid_state`, reason
`forget_pending`) until it has. An adapter missing from `ADAPTERS` keeps the mark.

## One tick's budget

A Worker has a limit on subrequests per invocation (50 on the free plan). Each tick of the Ninety
adapter spends at most 28 calls to the server, 2 more for its closing report, and 18 requests to
Ninety. A big first import (hundreds of to-dos) finishes over several ticks: a pass that runs out
records `budget_exhausted`, stays `enabling` (or goes on at the next tick when `active`), and
the next tick continues from what it saved. The Node host has no such limit and allows 1000 of each.

If a pass runs out of budget and changes nothing, the settings show `budget_too_small`: the
import can't finish at this limit (the Ninety reads alone use more than the 18 requests, for a
large account). The limit is not a setting today. Move the adapter to the Node host, or raise
`DEFAULT_BUDGET` in `packages/adapters/ninety/budget.ts` (and, on Cloudflare, run the adapter on
a paid plan, whose limit is 1000 subrequests per invocation) and deploy.

**One caveat of per-list blocking.** A to-do is created or adopted unless its own target list
still holds a task whose links aren't all read yet. A to-do you had already linked by hand to a
task in a different list, whose links aren't read yet, can therefore be created again in its
target list instead of adopting yours. Let the server finish reading links (`backfill`) before you
enable the adapter if you have such tasks.

## What the adapter owns

A task is the adapter's only when the server holds an ownership row for it. A link whose
external ID merely starts with `ninety:` owns nothing, and other writers (the apps, MCP tools,
link rules) cannot create such a link or change an adapter's link. The adapter creates, moves
and adopts tasks only in its scope lists, and edits or deletes only tasks it owns.

## Owner gates

These need your real accounts, so nobody can do them for you. None blocks running the
server with `ADAPTERS` empty.

- **G1 (Graph mode), before `ADAPTERS` is set anywhere.** On a test deployment, do one comments round trip
  through Graph (the adapter writes comments below a separator line in a task's note; the
  server cuts them off when the note comes back) and confirm the cut survives Graph's line
  endings. Do one adoption write to learn whether Graph accepts a change of a linked
  resource's `externalId`; set `ADOPT_PATCH_EXTERNAL_ID` from the answer.
- **G2, before adopting on production.** Survey the `externalId` values that Ninety's own
  integration wrote on your production links (shapes only) to confirm they cannot collide with
  `ninety:` and that their URLs match `link_pattern`.
- **G3, before you enable rocks.** Confirm the rock URL shape
  `https://app.ninety.io/company/<companyId>/rocks/<id>` from one real rock link.
- **G4 (Graph mode), before you turn writes on.** On a test deployment, choose the note field,
  edit a synced task's note in Potem, and let the adapter send it. Then wait for the server's
  next sync cycles and read the task's note again. A pass is a note that still holds exactly
  what you sent; if Graph rewrites it after the adapter's read-back, leave the note field off.

Test the first run on a secondary deployment, with writes off, and give test lists a
recognizable prefix.

## Sealing a secret from another client

An app sends a secret (the Ninety token) so that only the adapter can read it. The adapter
publishes a P-256 public key as `public_key` in its settings (`null` while it is removing). The
app seals each secret to that key and sends the result in `sealed_secrets` with the settings
`rev` it read the key at.

The scheme is ECIES from basic primitives: a fresh ephemeral P-256 key, ECDH with `public_key`,
HKDF-SHA256 to 32 bytes (salt: the ephemeral and the public key, raw; info:
`potem-adapter-secret/v1|<adapter id>|<field id>|<settings rev>`), then AES-256-GCM with a
random 12-byte nonce and the info as additional data. The envelope is
`{ "v": 1, "epk", "nonce", "ct" }`, with every value base64url.

`packages/adapters/seal-vector.json` is a test vector for it: a fixed recipient key, ephemeral
key, nonce and plaintext, with the expected envelope. `seal-vector.gen.ts` generates it with
`node:crypto`, an implementation independent of the one under test. The adapter, the web client
and potem-apple must each reproduce its bytes. A client in another language should pass the same
vector before it sends a real token.
