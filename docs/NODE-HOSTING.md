# Run on Node.js or Docker

This guide runs the MCP server as a single Node.js process instead of a Cloudflare Worker. The
tools, the OAuth consent flow, and the Microsoft sign-in are the same on both hosts. On Node, one
SQLite file holds everything the Worker keeps in KV and Durable Objects: the task cache, the
sealed Microsoft tokens, the MCP client grants, and the list configuration.

For the Cloudflare deployment, see the [deployment guide](../DEPLOYMENT.md). To decide where to
run the Node host and how to test it first, see [Choose a host](#choose-a-host).

## Prerequisites

You need the following:

- Docker or Podman, or Node.js 24 or later. Node 24 provides the built-in `node:sqlite` module
  that the server uses; there is no native SQLite dependency.
- For anything beyond local testing, a reverse proxy that serves the server over HTTPS at a
  public hostname, such as Caddy, nginx, or a Cloudflare Tunnel. Microsoft Entra ID accepts
  `http` redirect URIs only for `localhost`, and remote MCP clients such as Claude.ai connect
  over HTTPS.
- A Microsoft Entra app registration, set up as described in
  [Microsoft Entra app registration](../DEPLOYMENT.md#microsoft-entra-app-registration). The
  only difference on Node is the redirect URI, covered in the next section.

## Register the redirect URI

In the Entra app registration, go to **Authentication** and set the **Web** redirect URI to:

```text
https://HOST/auth/microsoft/callback
```

Replace `HOST` with the public hostname your reverse proxy serves. It must match
`SERVICE_BASE_URL` exactly, including any port. For local testing, register
`http://localhost:8787/auth/microsoft/callback` instead.

## Configure the environment

The server reads its settings from environment variables. The names are the same as the Worker's
secrets and `vars`; the Node host adds `MSTODO_DB`, `BACKUP_KEEP`, `BACKUP_DIR`, `PORT`, and `HOST`.

These variables are required:

| Variable | Value |
| --- | --- |
| `SERVICE_BASE_URL` | The public `https` origin your reverse proxy serves, for example `https://todo.example.com`. |
| `MS_TENANT_ID` | The Entra directory (tenant) ID. |
| `MS_CLIENT_ID` | The Entra application (client) ID. |
| `MS_CLIENT_SECRET` | The Entra client secret value. |
| `OWNER_EMAIL` | The Microsoft account allowed to sign in. Every other account is refused before any token is stored. |
| `OWNER_OBJECT_ID` | Optional, unless `MS_TENANT_ID` is `common` or `organizations`, or `OWNER_EMAIL` is the account's `mail` address rather than its `userPrincipalName`. The account's object ID (the `id` from the `whoami` tool). When set, sign-in also requires this ID. |

`SERVICE_BASE_URL` fixes the OAuth issuer, the token audience, and the Microsoft redirect URI.
The server ignores the `Host` and `X-Forwarded-*` request headers, so a request that arrives
under a different name can't change them. The server refuses to start if the value is missing,
isn't `https`, or has a path, query, or fragment; a trailing `/` is accepted. Plain `http` is
accepted only for `localhost` and `127.0.0.1`, for local testing.

These variables are optional:

| Variable | Default | Purpose |
| --- | --- | --- |
| `TIMEZONE` | `UTC` | The IANA time zone for dates given without a zone, such as `America/New_York`. |
| `MSTODO_DB` | `/data/mstodo.sqlite` | Path of the SQLite database file. |
| `SYNC_SOURCE` | `graph` | Where tasks live: `graph` (Microsoft To Do, the database is a cache) or `standalone` (the database is the only copy). See [Standalone mode](#standalone-mode). |
| `ADAPTERS` | empty | The adapters this server knows, as a JSON array of `id`, `name`, `icon` and `link_pattern`. Empty turns adapters off. |
| `ADAPTER_SEAL_KEY` | none | Required when `ADAPTERS` names an adapter: at least 32 characters, used to seal the adapter's secrets in its own database. The server refuses to start without it. See [Adapters](#adapters). |
| `ADAPTER_DB` | `<MSTODO_DB name>-adapter-ninety.db` beside `MSTODO_DB` (`/data/mstodo-adapter-ninety.db` with the default `MSTODO_DB`) | The adapter's SQLite file, created with mode `0600`. Each server needs its own; two servers must not share one. |
| `ADOPT_PATCH_EXTERNAL_ID` | `false` | How an adapter adopts a task's link: `true` changes the link's external ID in place; `false` deletes the link and creates it again. |
| `BLOB_DIR` | `blobs` beside `MSTODO_DB` | Directory for attachment files and theme images. Created at startup. In standalone mode these files are the only copy of an attachment, so back it up with the database. Graph mode now caches attachments here too. The directory is tightened to `0700` at startup. A daily sweep removes files no attachment or theme image refers to. |
| `BACKUP_KEEP` | `7` in standalone mode, `0` in Graph mode | How many daily copies of the database to keep. `0` turns the daily backup off. A whole number from 0 to 365. See [Back up the database](#back-up-the-database). |
| `BACKUP_DIR` | `backups` beside `MSTODO_DB` | Directory for the daily copies. When backups are on, the server creates it at startup, tightens an existing one to mode `0700` when it owns it (logging `backup_dir_mode_unchanged` when it can't), and refuses to start if it can't write there. |
| `PORT` | `8787` | The HTTP port the server listens on. |
| `HOST` | `127.0.0.1` | The address the server binds. The container image sets `0.0.0.0` so the published port reaches it; Compose still publishes the port on `127.0.0.1` only. |

The Worker's feature and tuning variables, such as `ENABLE_MY_DAY`, `ENABLE_CHECKLIST_CACHE`,
`ENABLE_TASK_SUBSCRIPTIONS`, and `DELTA_SYNC_INTERVAL_MIN`, work the same way on Node. So do
`ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and `ACCESS_HANDOFF_REDIRECT_URIS`, for Cloudflare Access in front of the sync API through
Cloudflare Tunnel, and `APPLE_TEAM_ID` and `APPLE_BUNDLE_IDS`. The
[deployment guide](../DEPLOYMENT.md) describes each one.

The database holds sealed Microsoft tokens, the MCP client grants, and the task cache in plain
text. The server creates it, and its `-wal` and `-shm` files, readable by its own user only
(mode `0600`). The token encryption key derives from `MS_CLIENT_SECRET`, so if you rotate the
secret, sign in to Microsoft again.

## Standalone mode

With `SYNC_SOURCE=standalone`, the server keeps tasks in its own database instead of
syncing Microsoft To Do. The sync API and the MCP tools work without calling Microsoft.
Sign-in still uses the Microsoft account in `OWNER_EMAIL`, so the Entra registration is
still required.

The server decides the mode at its first startup on a database and stores it there:

- An empty database takes the mode from `SYNC_SOURCE`.
- A database that already holds lists, tasks or Microsoft tokens is stored as Graph
  mode, even with `SYNC_SOURCE=standalone`.

Later startups use the stored mode. When `SYNC_SOURCE` disagrees with it, the server
runs no sync and `/health` answers `503` with `"ok": false`, `"service"`, `"version"`,
`"host": "node"`, `"error": "sync_source_mismatch"` and the `stored` and `configured`
values. Set `SYNC_SOURCE` back to the stored value to recover. A healthy `/health`
reports the mode as `"source"`. If the database can't be read, `/health` answers `503`
with `"error": "index_unavailable"`.

In standalone mode:

- Delta sync, Graph change notifications and the Microsoft token refresh are off.
  The `resync`, `subscription_status` and `recreate_subscriptions` tools answer
  `unavailable_in_standalone_mode`. The other MCP tools work from the database alone.
- A new database starts with one list, the default list "Tasks", which can't be
  deleted.
- Attachments are stored only in `BLOB_DIR`.
- Sign-in stores the owner's identity but no Microsoft tokens.
- A sign-in by a different Microsoft account than the one already stored is refused
  with `403` (`owner_mismatch`). Nothing is deleted. In Graph mode the same sign-in
  clears the cache, because Microsoft holds the data.

The database and `BLOB_DIR` are the only copy of your tasks and files. A standalone server
keeps a copy of the database each day in `BACKUP_DIR`, but those copies are on the same disk,
and attachment files aren't copied. Copy `BACKUP_DIR` and `BLOB_DIR` to another machine; see
[Back up the database](#back-up-the-database). The apps' export and import is a second copy you
control. If you set `BACKUP_KEEP=0`, the server logs `standalone_mode_no_backup` at each start
as a reminder.

## Run with Docker Compose

The repository includes a Dockerfile and a Compose file in `workers/server/src/hosts/node/`.

1. In `workers/server/src/hosts/node/`, create a file named `.env` with your settings:

   ```text
   SERVICE_BASE_URL=https://HOST
   MS_TENANT_ID=TENANT_ID
   MS_CLIENT_ID=CLIENT_ID
   MS_CLIENT_SECRET=CLIENT_SECRET
   OWNER_EMAIL=OWNER_EMAIL
   TIMEZONE=America/New_York
   ```

   Replace each uppercase placeholder with your value. `TIMEZONE` is optional and defaults to
   `UTC`. The repository's `.gitignore` excludes `.env` files.

1. From `workers/server/src/hosts/node/`, build and start the container:

   ```sh
   docker compose up -d --build
   ```

   The container runs as the unprivileged `node` user and keeps its database in the
   `mstodo-data` volume, mounted at `/data`. It listens on `127.0.0.1:8787` only, so it's
   reachable through your reverse proxy and not directly from the network.

1. Point your reverse proxy at `http://127.0.0.1:8787`.

1. Check that the server answers through the proxy:

   ```sh
   curl https://HOST/health
   ```

   The response is a JSON object that includes `"ok":true` and `"host":"node"`.

If you build with Podman, add `--format docker` to `podman build`. Podman's default OCI image
format drops the `HEALTHCHECK` instruction.

## Run without Docker

To run the server directly on Node.js 24 or later:

1. Install the dependencies and build the bundle:

   ```sh
   pnpm install --frozen-lockfile
   pnpm run build:node
   ```

   The build writes `dist/main.mjs`.

1. Set the environment variables from [Configure the environment](#configure-the-environment),
   including `MSTODO_DB` if `/data` doesn't exist on this machine.

1. Start the server:

   ```sh
   pnpm run start:node
   ```

The server listens on `127.0.0.1` unless you set `HOST`. Keep it on loopback behind a reverse
proxy; setting `HOST=0.0.0.0` exposes plain-HTTP OAuth and MCP traffic to your network.

Run it under a service manager such as systemd so that it restarts after a failure. On `SIGTERM`
or `SIGINT`, the server stops taking requests, finishes in-flight work, and closes the database,
within 29 seconds at the most. Give the service manager a stop timeout of at least 35 seconds;
the Compose file sets `stop_grace_period: 40s`.

## Connect an MCP client

Add a connector in your MCP client with the URL `https://HOST/mcp`. The first connection opens
the same consent page as the Worker: you approve the client, then sign in to Microsoft as the
owner account. See
[Connect from Claude.ai or your own AI MCP consumer](../DEPLOYMENT.md#7-connect-from-claudeai-or-your-own-ai-mcp-consumer)
for the client side.

## Run one instance only

Run exactly one server process per database file. The server serializes Microsoft token
refreshes and the sync loop inside one process, and a second process would run its own refreshes
and sync cycles alongside the first.

The server enforces this rule. At startup it claims a lock row in the database and refreshes it
every 20 seconds. A second process that opens the same file logs `instance_lock_refused` and
exits with a non-zero status. A process releases the lock whenever it exits, including after a
fatal error. If a process is killed without exiting cleanly, for example with `kill -9`, a new
process can take over 60 seconds after the last refresh. Until then, a restart fails and your
service manager retries it.

The lock is a lease. A process whose event loop stalls for more than 60 seconds can lose it to a
new process, and exits when its next refresh finds that the lock has moved.

The Compose file sets `replicas: 1`. Don't scale the service, and don't point two containers at
the same volume.

## Request size limits

The server caps every request body before routing it, because a Node process has no platform
limit like a Worker's. A request over its cap gets HTTP `413`:

| Path | Cap |
| --- | --- |
| `/mcp` | 4 MiB |
| `/upload` | 61 MiB (the 60 MiB upload batch limit plus multipart framing) |
| `/register`, `/token`, `/authorize`, `/auth/*`, `/.well-known/*`, `/webhook` | 64 KiB |
| Everything else | 1 MiB |

An `/upload` POST without a `?t=` link token gets HTTP `401` before the server reads its body.
The upload page always sends the token in `?t=`.

Set a body limit in your reverse proxy as well, such as `client_max_body_size` in nginx or
`request_body { max_size }` in Caddy, sized to the `/upload` cap. Rate limits on `/register`,
`/token`, and `/authorize` also help: dynamic client registration is open by design.

## Back up the database

### Daily copies

Once a day the server writes a copy of the database to `BACKUP_DIR`, named after the database
file and the time in UTC, for example `mstodo-20261201T030405Z.sqlite`. It keeps the newest
`BACKUP_KEEP` copies and deletes older ones; it never deletes other files in the directory. The
first copy is made about 15 minutes after the server starts, and the time of the last attempt is
stored in the database, so a restart doesn't make an extra copy. Each copy is a complete
database, written with SQLite's `VACUUM INTO` while the server runs. When the Ninety adapter
runs, its database is copied the same way into the same directory, named after its own file
(for example `mstodo-adapter-ninety-20261201T030405Z.sqlite`), with the same `BACKUP_KEEP`.
Those copies hold the adapter's secrets sealed under `ADAPTER_SEAL_KEY`; keep that key to use them.

This is on by default in standalone mode (7 copies) and off in Graph mode, where Microsoft To Do
holds the tasks. The log shows `db_backup_on` at startup, `db_backup_done` for each copy, and
`db_backup_failed` when a copy can't be written; a failed copy is tried again an hour later.
A copy is written under a temporary name (`….sqlite.tmp`) and renamed when it is complete, so
an interrupted copy is never counted as one; the next run deletes it.

The copies are on the same disk as the database, so they protect against mistakes and a damaged
database, not a lost disk. Copy `BACKUP_DIR` somewhere else on a schedule.

To restore a copy:

1. Stop the server.
2. Copy (don't move) the backup over `mstodo.sqlite`, and delete any `mstodo.sqlite-wal` and
   `mstodo.sqlite-shm` files.
3. Make sure the server's user owns the file and can read it. In the container image that is the
   `node` user.
4. Start the server.

Each copy carries a new sync epoch, so every app and browser runs a full sync against the
restored database instead of keeping changes made after the copy. A restore also brings back
the MCP client grants as they were: if you ran `revoke_all_connections` after the copy was
made, run it again.

### Copies you make yourself

The database uses SQLite's write-ahead log, so recent changes can sit in `mstodo.sqlite-wal`
rather than in the main file. Copying `mstodo.sqlite` alone while the server runs can produce an
incomplete backup. Use one of these methods:

- Stop the container or process, then copy `mstodo.sqlite` together with any
  `mstodo.sqlite-wal` and `mstodo.sqlite-shm` files.
- Make an online backup while the server runs, with Node's SQLite backup function:

  ```sh
  docker compose exec mstodo-mcp node --input-type=module -e \
    "import { DatabaseSync, backup } from 'node:sqlite'; await backup(new DatabaseSync('/data/mstodo.sqlite'), '/data/mstodo-backup.sqlite')"
  ```

  Then copy `/data/mstodo-backup.sqlite` out of the volume. Without Docker, run the same
  `node` command with your `MSTODO_DB` path.

In standalone mode, also copy the `BLOB_DIR` directory, which holds the only copy of each
attachment; the daily copies don't include it. Back up the database first, then the directory: a
file the database doesn't refer to is harmless, but a missing file is a lost attachment. A
daily sweep deletes files the current database no longer refers to, so after you restore an
older copy, attachments deleted since then are missing unless your copy of `BLOB_DIR` has them.

Treat backups as secrets. They contain sealed Microsoft tokens and the MCP client grants.

## Adapters

The setup, settings and staged writes are in [ADAPTERS.md](ADAPTERS.md). When `ADAPTERS` names `ninety`, the Ninety adapter runs inside the server process. It calls the server in process, never over the network, and syncs once a minute on its own timer. Its settings, sealed secrets and snapshots live in `ADAPTER_DB`, separate from the server's database.

Set `ADAPTER_SEAL_KEY` to a random string of at least 32 characters and keep it with your other secrets. If you change it, the adapter can no longer open what it stored. It doesn't crash: the settings show the token as not set with `secrets_unreadable`, the sync stops in `error`, and you can paste the token again, or remove the adapter from the server only (the adapter can't remove what it can no longer open) and set it up again. The daily database copy (see [Back up the database](#back-up-the-database)) includes `ADAPTER_DB` whenever the adapter runs and backups are on.

## Differences from the Cloudflare Worker

The tools and their inputs and outputs are identical. The hosting differs in these ways:

- **Logs.** Workers Observability isn't available. The server writes the same structured JSON
  log lines to standard output and standard error; collect them with `docker logs` or your
  service manager.
- **Scheduling.** A timer in the process replaces the Durable Object alarm and the 15-minute
  cron. The sync schedule is stored in the database, so a restart resumes it. When a sync run
  fails, the server retries it 60 seconds later; Cloudflare retries a failed alarm with its own
  backoff. The 15-minute timer also deletes expired OAuth records from the database.
- **Limits.** Cloudflare's per-invocation subrequest budget and the free-tier tuning advice in the
  deployment guide don't apply. The tuning variables still control how much work each sync cycle
  does.
- **Scale.** One process serves one owner. There is no multi-replica mode.
- **Request bodies.** The server enforces its own size caps; see
  [Request size limits](#request-size-limits).

## Known limitations

- Registered MCP clients never expire, on either host. Each client registration adds a small row
  to the database.

## Choose a host

### Test in three stages

1. **Local.** Run `docker compose up` with `SERVICE_BASE_URL=http://localhost:8787` and
   `ENABLE_TASK_SUBSCRIPTIONS=false`, because Microsoft Graph can't deliver change notifications
   to `localhost`. Use a test Entra app registration with the redirect URI
   `http://localhost:8787/auth/microsoft/callback`. Connect a client from the same machine:

   ```sh
   claude mcp add --transport http NAME http://localhost:8787/mcp
   ```

   Approve the consent page in Chrome or Firefox. Safari refuses the consent cookie over plain
   `http`, so the consent step fails there until you use an `https` origin.

   To get a public `https` origin without opening ports, use Tailscale Funnel or a Cloudflare
   Tunnel, and set `SERVICE_BASE_URL` and the redirect URI to that origin.

1. **Public HTTPS host.** Deploy to the host you chose, with `SERVICE_BASE_URL` set to its
   `https` origin, and connect your real MCP client.

1. **Failure checks.** Restart the server during a sync and confirm that sync resumes. Start a
   second copy on the same volume and confirm that it logs `instance_lock_refused` and exits.

### Requirements for any host

- Exactly one replica.
- A volume on block storage for the database. SQLite's write-ahead log needs local file
  locking.
- On redeploy, stop the old process before the new one starts. Otherwise the new process
  waits for the lock, for up to 60 seconds.

If you lose the database, you sign in again, reconnect each MCP client, and wait for a full
resync.

### A virtual machine

A small VM, such as a Vultr instance, an Azure B1s or B2s, or a Proxmox VM, is the simplest fit.
Run the same `compose.yaml` with `docker compose` or `podman compose`, and put Caddy or an
existing reverse proxy in front for TLS. Back up with `sqlite3 DB_PATH ".backup BACKUP_PATH"` or
with the container stopped. Never copy a live write-ahead-log database file.

### Railway

Deploy from the Dockerfile, attach a volume at `/data`, set the variables, and use the Railway
`https` domain as `SERVICE_BASE_URL`. Check Railway's current documentation for how volumes
limit replicas and whether a deploy overlaps the old and new containers.

### Azure Container Apps and App Service

Not recommended with their persistent storage. Both use Azure Files, an SMB or NFS network
share, and SQLite in write-ahead-log mode isn't safe on a network share: the database can be
corrupted. Container Apps also overlaps revisions during a deploy unless you use single-revision
mode with minimum and maximum replicas set to 1; otherwise the lock refuses the new revision for
up to 60 seconds.
