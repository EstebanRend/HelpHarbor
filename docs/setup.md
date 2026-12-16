# Local setup

## Requirements

| Tool | Version | Notes |
|---|---|---|
| Node.js | 22 or newer | `.nvmrc` pins 22 |
| pnpm | 10 (pinned in `package.json`) | `corepack enable` installs the pinned version |
| Docker | with the Compose plugin | runs MongoDB and Redis only; the apps run on the host |

## One-command startup

```bash
./scripts/dev.sh        # or: pnpm dev:local
```

The script:

1. checks Node.js and pnpm versions
2. copies `.env.example` to `.env` if `.env` does not exist
3. runs `pnpm install`
4. starts MongoDB (single-node replica set, `mongodb/mongodb-atlas-local`) and Redis with `docker compose up -d --wait`
5. runs `pnpm verify:mongo` until a multi-document transaction commits and rolls back, retrying while the replica set elects a primary
6. starts the API and the web app in watch mode with `pnpm dev`

Then open:

- agent console: <http://localhost:3000> (redirects to `/console`, or to `/login` when you are not signed in)
- API health: <http://localhost:4000/api/v1/health>

Before the first sign-in, set `SEED_DEMO_PASSWORD` in `.env` and run `pnpm seed` (see [Seed data](#seed-data)).

Other modes:

| Command | What it does |
|---|---|
| `./scripts/dev.sh infra` | Steps 1–5 only: containers up and verified, apps not started |
| `./scripts/dev.sh check` | Lint, typecheck, unit tests and build, the same steps as CI |
| `pnpm infra:down` | Stops the containers; data stays in named volumes |
| `docker compose down -v` | Stops the containers and deletes local data |

## Environment variables

All variables live in one `.env` file at the repository root. Never commit it; `.env.example` is the template.

| Variable | Used by | Default in `.env.example` | Purpose |
|---|---|---|---|
| `NODE_ENV` | API | `development` | `development`, `test` or `production` |
| `API_PORT` | API | `4000` | HTTP port of the NestJS API |
| `WEB_ORIGIN` | API | `http://localhost:3000` | Only origin allowed by CORS |
| `MONGODB_URI` | API, `verify:mongo` | `mongodb://localhost:27017/helpharbor?directConnection=true` | `directConnection=true` is needed for the single-node replica set |
| `REDIS_URL` | API | `redis://localhost:6379` | BullMQ jobs, realtime presence and the Socket.IO Redis adapter |
| `SESSION_IDLE_MINUTES` | API | `480` | A session ends after this long without a request |
| `SESSION_ABSOLUTE_HOURS` | API | `168` | A session ends this long after sign-in, however active |
| `COOKIE_SECURE` | API | `false` | `Secure` flag on the session cookie; defaults to `true` when `NODE_ENV=production` |
| `INBOUND_WEBHOOK_SECRET` | API | empty | HMAC secret of the simulated mail provider, at least 32 characters; empty disables the inbound webhook (503). See `docs/tickets-and-inbound.md` |
| `INBOUND_EMAIL_DOMAIN` | API | `inbound.helpharbor.example` | Workspace inbound addresses are `<slug>@<domain>`; ticket replies use `<slug>+<reply token>@<domain>` |
| `INBOUND_SIGNATURE_TOLERANCE_SECONDS` | API | `300` | Signed webhook requests further than this from the server clock are refused |
| `TICKET_REOPEN_WINDOW_DAYS` | API | `7` | Days after a ticket is solved during which staff may reopen it (0–90) |
| `SLA_BREACH_CHECK_SECONDS` | API | `60` (`0` under `NODE_ENV=test`) | Seconds between SLA breach checks, run as a BullMQ job scheduler on `REDIS_URL`; `0` turns the job off (0–3600) |
| `REALTIME_PRESENCE_TTL_SECONDS` | API | `30` | Seconds a presence entry lives after the socket's last heartbeat (15–300); clients send a heartbeat every third of it |
| `REALTIME_REDIS` | API | `true` (`false` under `NODE_ENV=test`) | Presence in Redis and the Socket.IO Redis adapter, so several API instances share rooms; `false` keeps both in the memory of one instance |
| `REALTIME_RELAY_INTERVAL_MS` | API | `500` (`0` under `NODE_ENV=test`) | Milliseconds between outbox relay polls that publish committed ticket changes to connected consoles (0–60000); `0` turns live updates off |
| `AI_PROVIDER` | API | `mock` | Where triage goes when no keyword rule decides: `mock` (deterministic, no network), `hosted` (OpenAI-compatible API, needs `AI_API_KEY`), `local` (OpenAI-compatible model server) or `off` (rules only). See `docs/ai/triage-and-knowledge-base.md` |
| `AI_BASE_URL` / `AI_MODEL` | API | empty | Required for `hosted` and `local`: base URL up to `/v1` and the model name |
| `AI_API_KEY` | API | empty | Required for `hosted`; never logged |
| `AI_TIMEOUT_MS` | API | `15000` | A provider call taking longer fails the suggestion with `timeout` (500–120000) |
| `AI_EMBEDDING_MODEL` | API | empty | Embedding model for knowledge-base retrieval on the same OpenAI-compatible API (`/embeddings`). Empty with `hosted`/`local` = text retrieval only; `mock` always uses its hashing embedder |
| `KB_RETRIEVAL` | API | `local` | `local` ranks published chunks in the API; `atlas` uses `$vectorSearch` + `$search` (create the indexes with `db:indexes` and `KB_RETRIEVAL=atlas`, `KB_VECTOR_DIMENSIONS`) |
| `KB_EMBED_INTERVAL_SECONDS` | API | `30` (`0` under `NODE_ENV=test`) | BullMQ sweep that chunks articles published before chunking existed and re-embeds chunks of another embedding model; 0 turns it off |
| `REPORT_ROLLUP_INTERVAL_SECONDS` | API | `900` (`0` under `NODE_ENV=test`) | BullMQ job that stores the daily SLA rollups of complete local days; 0 turns it off (reports then compute every day from the event log) |
| `REPORT_ROLLUP_LOOKBACK_DAYS` | API | `7` | Complete days each rollup run recomputes, so late events (e.g. breaches noticed later) still reach the rollups |
| `AI_TRIAGE_QUEUE` | API | `bullmq` (`inline` under `NODE_ENV=test`) | `bullmq` runs triage jobs from the `ai-triage` queue on `REDIS_URL`; `inline` runs them inside the request |
| `JOB_MAX_ATTEMPTS` | API | `3` | Attempts a background job gets (1–10). Model outages, timeouts and malformed answers are retried; the last attempt stores the failure. See `docs/operations/jobs-and-logging.md` |
| `JOB_BACKOFF_MS` | API | `5000` | Wait before the second attempt (100–600000); each further attempt waits twice as long |
| `LOG_FORMAT` | API | `json` in production, `text` otherwise | `json` writes one redacted JSON object per line with `requestId`/`jobId` |
| `SEED_DEMO_PASSWORD` | `pnpm seed` | empty | Password for every demo account, at least 12 characters; the seed refuses to run without one |
| `API_BASE_URL` | web (server side and build) | `http://localhost:4000` | Where the Next.js server reaches the API, and where `/api/*` is proxied. Rewrites are fixed at build time, so set it before `pnpm build` |
| `APP_VERSION` | API | not set (`0.0.0`) | Reported by the health endpoint |

The API validates its variables at startup and lists every invalid one before exiting, for example:

```text
Invalid API configuration:
  - MONGODB_URI: must be a mongodb:// or mongodb+srv:// connection string
  - REDIS_URL: must be a redis:// or rediss:// URL
```

## Seed data

```bash
# in .env: SEED_DEMO_PASSWORD=<your own, 12+ characters>
pnpm seed
```

`pnpm seed` builds the API, creates collections, validators and indexes, and upserts three synthetic workspaces with their staff and 400 synthetic tickets:

| Workspace | Time zone | Admin | Lead | Agents |
|---|---|---|---|---|
| Acme Cloud (`acme-cloud`) | Europe/Madrid | `marta.admin@acme-cloud.example` | `luis.lead@acme-cloud.example` | `ana.agent@acme-cloud.example`, `pedro.agent@acme-cloud.example` |
| Globex Hosting (`globex-hosting`) | America/Bogota | `grace.admin@globex-hosting.example` | `hugo.lead@globex-hosting.example` | `tomas.agent@globex-hosting.example`, `ana.agent@acme-cloud.example` |
| Tidewater Telecom (`tidewater-telecom`) | America/New_York | `rosa.admin@tidewater-telecom.example` | `omar.lead@tidewater-telecom.example` | `kenji.agent@tidewater-telecom.example`, `lena.agent@tidewater-telecom.example` |

- Ana is an agent in both workspaces, so the workspace switcher has something to switch.
- All companies, people and addresses are fictional and use the reserved `.example` domain; no real data is ever loaded.
- Ids are fixed, so re-running the seed changes nothing. A password is only re-hashed when `SEED_DEMO_PASSWORD` changes.
- The seed refuses an empty, short or placeholder password; the password lives only in your `.env`.

### Resetting a demo

`pnpm demo:reset` drops the whole database and seeds it again, so a demo that
visitors changed starts over with the same accounts, tickets and digest as a
fresh seed. It checks `SEED_DEMO_PASSWORD` before dropping anything, refuses to
run with `NODE_ENV=production`, and refuses a database that is not on this
machine unless you pass `pnpm demo:reset -- --allow-remote`. Never point it at
a database with real conversations. Exit codes: 0 done, 1 seed failed, 2
refused or usage error.

### Indexes

The API creates collections, validators and indexes when it starts. To do it
without starting the API, or to check a database without changing it (after
`pnpm build`):

```bash
pnpm --filter @helpharbor/api db:indexes        # apply, then verify
pnpm --filter @helpharbor/api db:indexes:check  # verify only: exit 0 all match, 1 missing/different, 2 no connection
pnpm --filter @helpharbor/api db:backup <dir>         # logical backup (no sessions); see docs/operations/backup-and-restore.md
pnpm --filter @helpharbor/api db:backup:verify <dir>  # re-hash against the manifest: exit 0 intact, 1 damaged
pnpm --filter @helpharbor/api db:restore <dir>        # into an empty database only; digests re-checked
```

Staging runs the first command before every release; see
[operations/staging.md](operations/staging.md).

### Synthetic tickets

The seed also writes 400 tickets (Acme Cloud 180, Globex Hosting 140, Tidewater Telecom 80) with about 1,100 messages, 160 customers and their ticket events (`apps/api/src/seed/synthetic-tickets.ts`):

- Every status, priority and queue view has tickets; conversations mix customer mail, public agent replies and internal notes, and about a third of the customer mail is HTML. A few emails carry a script, a tracking image, a `javascript:` link and a style block, stored only after the same sanitizer the webhook uses.
- The data is a pure function of fixed inputs: ids, reply tokens, names, texts and dates come from SHA-256 of the workspace slug and ticket number, and all activity lies in the 60 days before 2026-11-30 17:00 UTC. Nothing depends on the clock or `Math.random()`.
- Re-running the seed reports `0 inserted, 0 updated` and the same digest. The seed reads the documents back after writing and fails if their digest differs from the generated one; a synthetic document edited by hand is put back.
- The ticket counter of each workspace is raised to at least the highest synthetic number, so mail received later continues at #181, #141 and #81.
- The seed refuses to run when a workspace already has tickets or customers it did not create with the same numbers or emails, so it never overwrites real conversations. Seed a fresh database instead.

Each workspace also gets three starter macros (`apps/api/src/seed/demo-macros.ts`): "Invoice download steps", "Escalated to engineering" (internal note) and "Resolved, closing the loop". They are inserted once; later runs report them as unchanged and keep any edits a lead made. See [macros](ticket-lifecycle-and-macros.md#macros).

## End-to-end tests

Playwright tests in `apps/e2e` drive the built web app and API in Chromium: sign-in, returnTo handling, workspace switching, sign-out, and the forbidden cases (agent on admin pages, foreign workspace, missing CSRF token, foreign origin, anonymous API calls).

```bash
./scripts/dev.sh infra                                   # MongoDB + Redis
pnpm build && pnpm seed                                  # SEED_DEMO_PASSWORD set in .env
pnpm --filter @helpharbor/e2e exec playwright install chromium   # once
SEED_DEMO_PASSWORD=<same as .env> pnpm e2e
```

The queue tests read the synthetic tickets; the inbound tests sign webhook calls with `INBOUND_WEBHOOK_SECRET` (a fixed test value unless you set one) and post them straight to the API, so an API that Playwright reuses must run with the same secret.

Playwright starts the API (`apps/api/dist`) on port 4000 and `next start` on port 3000, or reuses servers already running there. To use other ports, set `E2E_API_PORT`/`E2E_WEB_PORT` and build the web app with the matching `API_BASE_URL`, because the `/api/*` rewrite is fixed at build time. A failed run leaves traces in `apps/e2e/test-results`.

## Continuous integration

`.github/workflows/ci.yml` runs on every push to `main` and on pull requests:

- **checks**: `pnpm install --frozen-lockfile`, then lint, typecheck, tests and build, with the pnpm store cached between runs. The API tests start a throwaway `mongod` through `mongodb-memory-server` (downloaded once and cached), so auth and tenancy run against a real MongoDB without Docker. A Redis service container backs the tests that need Redis (SLA breach job, realtime presence and two API instances sharing rooms through the Redis adapter); locally they are skipped unless `HELPHARBOR_TEST_REDIS_URL` points at a Redis database they may flush, e.g. `redis://localhost:6379/15`
- **e2e**: starts MongoDB with `./scripts/dev.sh infra`, builds, seeds with a throwaway password and runs the Playwright suite (sign-in, forbidden access, queue and conversation, inbound mail through the UI); the report and traces are uploaded when it fails
- **infrastructure**: starts the Compose stack on a clean runner with `./scripts/dev.sh infra` and verifies a MongoDB transaction
- **staging-config**: `terraform fmt`, `validate` and `test` for `infra/staging/` (mocked providers, no credentials), then builds the `api` and `web` images from the root `Dockerfile`

The manual **Staging images** workflow pushes both images to GHCR tagged with the commit SHA; deploying them is described in [operations/staging.md](operations/staging.md).

All jobs start from a fresh checkout, so a green run also confirms that a clean clone builds.

## Troubleshooting

- **`MongoDB is not running as a replica set`**: the URI is pointing at another MongoDB. Stop it, or change the port mapping in `compose.yaml` and `MONGODB_URI`.
- **API exits with `Invalid API configuration`**: compare `.env` with `.env.example`.
- **Console header says "API is unreachable"**: the API is not running on `API_BASE_URL`; check the `pnpm dev` output.
- **Sign-in says "Sign-in failed"** with `origin_not_allowed` in the API response: open the web app on the exact `WEB_ORIGIN` (for example `localhost`, not `127.0.0.1`).
- **`seed failed: SEED_DEMO_PASSWORD must be set`**: choose a password of 12 or more characters in `.env`.
