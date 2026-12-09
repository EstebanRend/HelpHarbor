# Staging environment and runbook

Staging runs the same container images that a release would ship, on managed
services, with AI triage on the deterministic mock provider and only the
synthetic seed data. It is a shared test environment, not a production
system: no real customer mail goes to it and nothing in it is backed up for
recovery beyond the provider defaults below.

> **Status:** the configuration in `infra/staging/` is validated and tested in
> CI against mocked providers, and the images' build steps were replayed
> locally (see [Verification](#verification)). It has not been applied to a
> cloud account from this repository yet — the first apply follows
> [First provisioning](#first-provisioning).

## Layout

```mermaid
flowchart LR
  browser[Browser] -->|HTTPS staging.example| web[Render web service<br/>helpharbor-web image]
  mail[Mail provider] -->|signed POST /api/v1/inbound/email| api
  web -->|"/api/* rewrite incl. Socket.IO<br/>Server Components"| api[Render web service<br/>helpharbor-api image<br/>BullMQ workers in process]
  api -->|private network| redis[(Render Key Value<br/>noeviction, journal)]
  api -->|TLS, IP access list| mongo[(MongoDB Atlas Flex<br/>replica set)]
```

| Piece | Service | Why |
|---|---|---|
| Web | Render web service, image `helpharbor-web:<sha>`, `/healthz` | Next.js standalone server; the browser only talks to this origin |
| API | Render web service, image `helpharbor-api:<sha>`, `/api/v1/health`, custom domain `api.<domain>` | NestJS API, Socket.IO gateway, outbox relay, SLA breach checks, triage worker |
| MongoDB | Atlas Flex cluster (replica set), user `helpharbor-api` with `readWrite` + `dbAdmin` on `helpharbor` only | Transactions for ingest and ticket commands; `dbAdmin` lets the index step re-apply validators |
| Redis | Render Key Value, `noeviction`, `journal_snapshot`, private network only | BullMQ jobs, presence, Socket.IO adapter |
| State | S3-compatible bucket (`backend.hcl`) | Terraform state holds generated secrets |

The API has a public hostname because the web image's `/api/*` rewrite is
fixed at build time and must point at a name known before the services exist.
The browser still never calls it directly: the session cookie belongs to the
web origin and the API refuses socket handshakes from other origins
(`WEB_ORIGIN`).

## Secrets and configuration

| Value | Where it comes from | Where it lives |
|---|---|---|
| Atlas service account (`MONGODB_ATLAS_CLIENT_ID`/`_SECRET`) | Atlas organization, project-creator role | Operator's environment only |
| Render API key (`RENDER_API_KEY`, `RENDER_OWNER_ID`) | Render account settings | Operator's environment only |
| MongoDB user password | `random_password.mongodb` (40 alphanumerics) | Terraform state → API env `MONGODB_URI` |
| `INBOUND_WEBHOOK_SECRET` | `random_password.inbound_webhook` (64 alphanumerics) | Terraform state → API env; `terraform output -raw inbound_webhook_secret` for the mail provider and E2E |
| `SEED_DEMO_PASSWORD` | Chosen by the operator when seeding | Typed into the seed shell; never stored in Terraform or git |
| Registry token (private images only) | GitHub token with `read:packages` | `registry_token` variable → Render registry credential |

`staging.tfvars` and `backend.hcl` are git-ignored; the `.example` files list
the non-secret settings. Rotating a generated secret: `terraform apply
-replace=random_password.inbound_webhook` (then update the mail provider), or
`-replace=random_password.mongodb` (the API restarts with the new URI).

Fixed settings worth knowing: `NODE_ENV=production` (Secure cookies, JSON
logs), `AI_PROVIDER=mock` (the variable refuses anything but `mock` or `off`),
`AI_TRIAGE_QUEUE=bullmq`, `REALTIME_REDIS=true`. Everything else uses the API
defaults described in [setup](../setup.md#environment-variables).

## First provisioning

1. **Accounts.** An Atlas organization with a service account, a Render team
   with an API key, a DNS zone for the staging domain, and an S3-compatible
   bucket with versioning and encryption for the state.
2. **Images.** Set the repository variable `STAGING_DOMAIN`, run the
   *Staging images* workflow on the commit to deploy and note the SHA it prints.
   Images are tagged only with commit SHAs; `latest` is refused by the
   Terraform variable check.
3. **Configure.**
   ```bash
   cd infra/staging
   cp backend.hcl.example backend.hcl        # fill in the bucket
   cp staging.tfvars.example staging.tfvars  # org id, domain, registry, Render outbound CIDRs
   export MONGODB_ATLAS_CLIENT_ID=… MONGODB_ATLAS_CLIENT_SECRET=… RENDER_API_KEY=… RENDER_OWNER_ID=…
   terraform init -backend-config=backend.hcl
   ```
4. **Apply.** `terraform plan -var-file=staging.tfvars -var image_tag=<sha> -out=staging.plan`,
   read the plan, then `terraform apply staging.plan`. The provider waits for
   each deploy, so the web service starts after the API release is live.
5. **DNS.** Create the two CNAME records from `terraform output dns_records`.
   Render issues the certificates once they resolve.
6. **Seed.** Open the API service's Shell in the Render dashboard and run:
   ```bash
   read -rs SEED_DEMO_PASSWORD && export SEED_DEMO_PASSWORD
   node dist/seed/seed.js
   ```
   The seed is idempotent; a second run reports `0 inserted, 0 updated` and
   the same synthetic-ticket digest.
7. **Smoke and E2E** — see [Checks after a deploy](#checks-after-a-deploy).

## Deploying a new version

1. Merge to `main`, wait for CI (it builds both images and runs the Terraform
   tests), run *Staging images* on that commit.
2. `terraform plan -var-file=staging.tfvars -var image_tag=<new sha> -out=staging.plan`.
   A normal deploy changes only the two `runtime_source.image.tag` values and
   `APP_VERSION`; anything else in the plan needs its own review.
3. `terraform apply staging.plan`. Render runs the API's **pre-deploy command**
   `node dist/database/indexes-cli.js` with the new image: it creates missing
   collections, re-applies validators, builds indexes and then verifies every
   declared index. If that fails, the release is not started and the previous
   one keeps serving.
4. Run the [checks](#checks-after-a-deploy) and record the SHA and result in
   the release notes.

## Checks after a deploy

```bash
curl -fsS https://api.<domain>/api/v1/health   # status ok, version = the deployed SHA
curl -fsS https://<domain>/healthz              # the web server alone
curl -fsS https://<domain>/api/v1/health        # the web → API rewrite
```

**Indexes.** In the API Shell: `node dist/database/indexes-cli.js --check`.
It changes nothing and exits 0 only when every declared index exists with the
declared key, uniqueness, TTL and partial filter; exit 1 lists what is missing
or different, exit 2 means it could not connect. Indexes present in the
database but not in code are printed as notes (for example one added by hand
while investigating a slow query) — remove or declare them.

**End-to-end.** The Playwright suite runs against a deployed environment when
`E2E_BASE_URL` is set; it starts no servers and sends webhook calls through
the web origin's `/api/*` proxy:

```bash
export E2E_BASE_URL=https://<domain>
export SEED_DEMO_PASSWORD=…                                  # the one used for the seed
export INBOUND_WEBHOOK_SECRET="$(terraform -chdir=infra/staging output -raw inbound_webhook_secret)"
pnpm e2e
```

The suite adds tickets, replies and SLA calendar versions to the seeded
workspaces. That is expected on staging; reset when the data gets in the way
(below).

**Demo walkthrough** (manual, with the seeded accounts): sign in as an agent,
open the queue, deliver a signed inbound email, watch it appear live in a
second browser, accept the mock triage suggestion and see the SLA badge
change, reply, solve. Note defects as issues with the deployed SHA.

## Rollback

| Situation | Action |
|---|---|
| New release misbehaves | `terraform apply -var-file=staging.tfvars -var image_tag=<previous sha>`. Both services return to the earlier images; the pre-deploy step re-checks indexes for that version. |
| Release never started (pre-deploy failed) | Nothing to roll back — the previous release still serves. Read the deploy log for the `problem:` lines, fix, deploy again. |
| Infrastructure change went wrong | Revert the commit in `infra/staging/`, plan, apply. Never edit resources in the dashboards — the next apply would undo it. |
| Data damaged | Staging holds only synthetic data: reset it (below). Atlas Flex takes daily snapshots that can be restored from the Atlas UI if the reset is not enough. |

Schema changes are additive by design (`ensureCollections` adds collections
and indexes and re-applies validators; it never drops anything), so an older
image runs against a newer database. When a release removes or reshapes an
index, it must ship in two steps: first a version that no longer needs it,
then one that drops it — otherwise a rollback would start against a database
it does not expect.

## Resetting the data

In the API Shell (the database user may drop collections but not the
database itself):

```bash
node -e "const {MongoClient}=require('mongodb');MongoClient.connect(process.env.MONGODB_URI).then(async c=>{for(const {name} of await c.db().listCollections().toArray())await c.db().collection(name).drop();await c.close()})"
node dist/database/indexes-cli.js
read -rs SEED_DEMO_PASSWORD && export SEED_DEMO_PASSWORD && node dist/seed/seed.js
```

Then restart the API service so in-memory caches and BullMQ schedulers start
clean. Redis needs no reset: job state is keyed by IDs that the new data will
not reuse.

## Teardown

The Atlas cluster has termination protection. To remove staging, set
`termination_protection_enabled = false`, apply, then `terraform destroy
-var-file=staging.tfvars -var image_tag=<any sha>`, and delete the DNS records.

## Verification

What was checked for this configuration, without cloud accounts:

- `terraform fmt`, `validate` and `terraform test` (`infra/staging/tests/`):
  the stack is planned and applied against mocked providers and checked for
  the connection strings, HTTPS origins, `AI_PROVIDER=mock`, the pre-deploy
  index step, one image tag for both services, `noeviction`, a
  database user limited to `readWrite` + `dbAdmin` on `helpharbor` (the
  index step runs `collMod` to re-apply validators), the IP access list, and
  that a moving tag, `0.0.0.0/0` and a hosted model are refused. CI runs the
  same commands and builds both images.
- The Dockerfile's steps replayed outside Docker: `pnpm deploy --prod` of the
  API and the standalone web build, started on a local MongoDB replica set and
  Redis with `NODE_ENV=production`; index script `--check` on an empty
  database (exit 1, every collection listed), apply twice (exit 0, 18
  collections, 35 indexes), `--check` (exit 0); seed; the Playwright suite in
  deployed mode (`E2E_BASE_URL`) through the web server's proxy.

Not done yet: an apply against real accounts, HTTPS on the custom domains,
and the E2E run and demo on the deployed staging.
