# Public demo and monitoring

The public demo is the [staging stack](staging.md) with `public_demo = true`:
the same images, HTTPS on the custom domains, AI on the deterministic mock
provider, and only synthetic seed data. Anyone may sign in with a published
password, so the database is reset to the seed every night and a scheduled
smoke test watches it from outside.

> **Status:** the reset job, notifications and monitor are configured and
> tested against mocked providers and a local production-mode stack (see
> [Verification](#verification)). The demo has not been applied to a cloud
> account from this repository yet.

## What a visitor gets

| Item | Value |
|---|---|
| Web | `https://<domain>` (API at `https://api.<domain>`, never called by the browser directly) |
| Accounts | The seeded accounts in [setup](../setup.md#seed-data), e.g. `ana.agent@acme-cloud.example` (agent), `luis.lead@acme-cloud.example` (lead), `marta.admin@acme-cloud.example` (admin) |
| Password | The value of `demo_password`, the same for every account; publish it next to the link |
| Data | Three fictional workspaces, 400 synthetic tickets, macros, SLA settings; reset every night |
| AI | `AI_PROVIDER=mock` — triage suggestions and reply drafts are deterministic and labelled as AI suggestions; no text leaves the deployment |

Everything a visitor changes is visible to the next visitor until the reset.
Inbound email is not connected to a mail provider on the demo; the webhook
secret stays in the Terraform state.

## Turning it on

In `staging.tfvars` (git-ignored) add:

```hcl
public_demo   = true
demo_password = "<at least 12 characters>"  # published, so it protects nothing
# demo_reset_schedule = "0 4 * * *"         # UTC, the default
```

`demo_password` is refused unless it has 12 characters and does not start
with a template value — the same rule the seed applies. Then
`terraform apply -var-file=staging.tfvars -var image_tag=<sha>` and seed once
from the API Shell with the same password:

```bash
read -rs SEED_DEMO_PASSWORD && export SEED_DEMO_PASSWORD && node dist/seed/seed.js
```

## Nightly reset

`render_cron_job.demo_reset` (in `infra/staging/demo.tf`) runs the API image
with `node dist/seed/seed.js --reset --allow-remote` on `demo_reset_schedule`:

1. checks the demo password before touching anything (a bad password leaves
   yesterday's data in place, exit 2);
2. drops the `helpharbor` database — the database user has `dbAdmin` on it,
   which includes `dropDatabase`;
3. creates collections, validators and indexes and seeds again; the log ends
   with the synthetic-data digest, the same on every run of the same release.

The job runs the same image tag as the API, so a reset never seeds data from
another release. It does not set `NODE_ENV`, because the seed refuses to reset
with `NODE_ENV=production`. Sessions are stored in the database, so everyone
is signed out at the reset; BullMQ jobs that point at dropped tickets fail
once and land in the dead-letter list.

## Monitoring

| Signal | Where | Who hears about it |
|---|---|---|
| Container health checks | Render: `GET /api/v1/health` (API), `GET /healthz` (web) | Render restarts the instance |
| Failed deploys, crashed instances, failed resets | `notification_override = failure` on both services and the reset job | E-mail to the Render workspace owner |
| Outside-in smoke test every 30 min | `.github/workflows/demo-monitor.yml` running `scripts/demo-smoke.mjs` | A failed scheduled run notifies the repository's watchers; the JSON report is kept for 14 days |
| Structured logs with request and trace IDs | Render log stream (`LOG_FORMAT=json`) | Searched on demand — see [jobs and logging](jobs-and-logging.md) |

### The smoke test

`scripts/demo-smoke.mjs` (Node 22, no dependencies) checks, in order:

| Check | Passes when |
|---|---|
| web liveness | `GET /healthz` answers `{status: "ok", service: "helpharbor-web"}` |
| sign-in page | `GET /login` answers 200 HTML |
| API health (direct) | only with `--api`: health is ok, security headers (`nosniff`, `DENY`, CSP `default-src 'none'`, no `X-Powered-By`) are present, version matches `--expect-version` |
| API health (through the web origin) | the same through the web server's `/api/*` rewrite, so a web image built for the wrong API is caught |
| demo sign-in | `POST /api/v1/auth/login` with the web origin returns an HttpOnly (and on HTTPS, Secure) session cookie, a CSRF token and an active workspace |
| ticket queue | `GET /api/v1/tickets?view=all` lists at least one ticket (catches an unseeded or failed reset) |
| realtime handshake | the Socket.IO polling handshake through the web origin returns an Engine.IO open packet |
| sign-out | `POST /api/v1/auth/logout` with the CSRF token answers 204, so monitoring leaves no sessions behind |

Any check slower than `--slow-ms` (default 2,000 ms) fails; each request
gives up after `--timeout-ms` (default 10,000). Checks that need a session
are skipped when sign-in failed. The script only signs in and out, so it can
run as often as needed without changing demo data; it never prints the
password or the session cookie. Exit codes: 0 every check passed, 1 a check
failed, 2 usage error (missing password, a URL with a path, `http://` without
`--allow-http`).

```bash
DEMO_SMOKE_PASSWORD=… pnpm demo:smoke --web https://<domain> --api https://api.<domain> --expect-version "$(cat VERSION)"
```

`terraform output demo_smoke_command` prints the command for the current
deployment. Run it after every deploy and after the first reset.

### Configuring the monitor workflow

Repository settings → Secrets and variables → Actions:

| Name | Kind | Value |
|---|---|---|
| `DEMO_WEB_URL` | variable | `https://<domain>`; the job is skipped while it is unset |
| `DEMO_API_URL` | variable | `https://api.<domain>` (optional) |
| `DEMO_EXPECT_VERSION` | variable | the deployed release, e.g. `1.0.0-rc.1` (optional) |
| `DEMO_SMOKE_PASSWORD` | secret | the demo password |

The workflow runs at minutes 7 and 37 and on demand (`workflow_dispatch`),
writes a table of the checks to the run summary and fails when any check
fails.

## When the monitor fails

| Failing check | First thing to look at |
|---|---|
| web liveness / sign-in page | Render web service events; roll back by applying the previous `image_tag` ([staging runbook](staging.md#rollback)) |
| API health | API service logs; a failed pre-deploy index step keeps the previous release running |
| API health through the web origin only | the web image was built with a different `API_BASE_URL` — rebuild with `https://api.<domain>` |
| demo sign-in `invalid_credentials` | the reset job's password differs from `DEMO_SMOKE_PASSWORD`, or the first reset with a new password has not run yet |
| demo sign-in `login_throttled` / 429 | the sign-in rate limit for the runner's address or account; wait for the window or check for abuse in the logs |
| ticket queue empty | the last reset failed after the drop — run the reset job manually from the Render dashboard |
| realtime handshake | Redis (Socket.IO adapter) or the `WEB_ORIGIN` setting |

## Verification

- `terraform test` (`infra/staging/tests/`): staging has no reset job; the
  public demo gets one on `0 4 * * *` running
  `seed.js --reset --allow-remote` from the API's image tag with the API's
  `MONGODB_URI`, the demo password and no `NODE_ENV`; both services and the
  job notify on failure; AI stays on the mock; a template password and a
  malformed schedule are refused; `demo_smoke_command` targets the domain.
- `scripts/tests/demo-smoke.test.mjs` (`pnpm test:scripts`) runs the smoke
  test against a fake deployment: healthy run (only sign-in and sign-out
  write), each fault reported by name, skipped session checks, version
  mismatch, slow answers, refused connections, command-line refusals, and
  that neither the password nor the cookie is printed.
- Local production-mode stack (API `NODE_ENV=production` + `next start` on a
  MongoDB replica set and Redis): smoke test 8/8, wrong password → exit 1
  with the session checks skipped, missing password → exit 2; the reset
  command exactly as the job runs it (no `NODE_ENV`) → same seed digest, then
  the smoke test passes again; neither log contains the demo password.
- `actionlint` on the monitor workflow.

Not done: an apply against real accounts, certificates on the custom domains
and a monitor run against them.
