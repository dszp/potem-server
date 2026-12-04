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
  `op://` reference). Rotating it means removing the adapter and setting it up again, because
  the adapter can no longer open what it stored.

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
3. Map your Ninety lists (personal to-dos, each team's to-dos and rocks, other teams' to-dos) to
   your Potem lists, or choose "New list…". Leave a list unmapped to leave it out. The lists you
   map are the adapter's scope; nothing else changes it.
4. Save your settings, then choose Enable.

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

Enter the token's expiry date in the settings. The adapter creates one task, in the first list
you mapped, 14 days before that date. If Ninety refuses the token (401), it creates one task saying
so and stops that pass. Test token answers 422 `token_refused` in the same case.

## Remove the adapter

Remove asks you to type the adapter's `name`. It first shows what it will delete, then deletes
the tasks the adapter owns and the lists it created, in batches, and never calls Ninety. It
keeps a task it does not own and any list it did not create or that still holds a task.

If the adapter cannot answer (503 `adapter_unavailable` or 502 `adapter_bad_response`), you can
remove it from the server alone by sending the same name as `confirm`. The server then deletes
its credential, scope, ownership rows, remembered form and state. Tasks and lists stay, and the
adapter's own copy of its settings is not touched. The credential no longer opens anything.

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
