# v1 scope (release candidate 1.0.0-rc.1)

HelpHarbor v1 is frozen at the surface below. Until v1.0.0 is tagged, only
fixes go in: no new routes, socket events or permissions. Anything else waits
for the v1.1 backlog at the end of this page.

The version lives in the root `VERSION` file and in every workspace
`package.json`; `apps/api/src/release/release-scope.spec.ts` fails when they
disagree, when `CHANGELOG.md` has no section for the version, or when the API
serves a route or socket event this page does not list (or lists one it no
longer serves). Access rules and rate limits of each route are audited
separately in [the endpoint audit](../security/endpoint-audit.md).

## What v1 includes

- Workspaces with session sign-in, CSRF protection, four roles and a
  deny-by-default permission matrix; every tenant record scoped by the session.
- Signed, idempotent inbound email that threads replies into tickets, with
  sanitized HTML.
- The ticket queue, conversation view, public replies and internal notes,
  the status machine with optimistic concurrency, audited assignment and macros.
- The SLA engine: business-hours calendars with holidays and DST, versioned
  policies, live clocks that pause and resume, breach detection by a job.
- Live updates over Socket.IO with presence and the replying banner, fed by
  an at-least-once outbox.
- Knowledge-base articles with review before publishing, triage suggestions
  and cited reply drafts. The AI provider is the deterministic mock unless a
  hosted or local model is configured; suggestions never change a ticket
  without an agent's decision.
- SLA reports with daily rollups, the KB gap report and CSV export.
- Rate limits, tracing headers, structured logs, logical backups with a
  restore drill, and the demo seed and reset commands.

## Frozen API surface

Generated from the route decorators; rewrite after a reviewed change with
`RELEASE_SCOPE_WRITE=1 pnpm --filter @helpharbor/api exec jest src/release`.

<!-- api:start -->
| Method | Path |
|---|---|
| POST | `/api/v1/auth/login` |
| POST | `/api/v1/auth/logout` |
| GET | `/api/v1/auth/session` |
| POST | `/api/v1/auth/switch-tenant` |
| GET | `/api/v1/health` |
| POST | `/api/v1/inbound/email` |
| GET | `/api/v1/jobs` |
| GET | `/api/v1/jobs/:jobId` |
| POST | `/api/v1/jobs/:jobId/retry` |
| GET | `/api/v1/kb/articles` |
| POST | `/api/v1/kb/articles` |
| GET | `/api/v1/kb/articles/:id` |
| PUT | `/api/v1/kb/articles/:id/draft` |
| POST | `/api/v1/kb/articles/:id/publish` |
| POST | `/api/v1/kb/articles/:id/return` |
| POST | `/api/v1/kb/articles/:id/submit` |
| GET | `/api/v1/kb/articles/:id/versions` |
| GET | `/api/v1/kb/articles/:id/versions/:number` |
| GET | `/api/v1/macros` |
| POST | `/api/v1/macros` |
| DELETE | `/api/v1/macros/:id` |
| GET | `/api/v1/macros/:id` |
| PUT | `/api/v1/macros/:id` |
| GET | `/api/v1/reports/kb-gaps` |
| GET | `/api/v1/reports/sla` |
| GET | `/api/v1/reports/sla/reconciliation` |
| GET | `/api/v1/sla/calendar` |
| PUT | `/api/v1/sla/calendar` |
| GET | `/api/v1/sla/policies` |
| PUT | `/api/v1/sla/policies/:priority` |
| GET | `/api/v1/tenant` |
| GET | `/api/v1/tenant/assignees` |
| GET | `/api/v1/tenant/members` |
| GET | `/api/v1/tickets` |
| GET | `/api/v1/tickets/:id` |
| PATCH | `/api/v1/tickets/:id` |
| GET | `/api/v1/tickets/:id/ai/drafts` |
| POST | `/api/v1/tickets/:id/ai/drafts` |
| GET | `/api/v1/tickets/:id/ai/triage` |
| POST | `/api/v1/tickets/:id/ai/triage` |
| POST | `/api/v1/tickets/:id/ai/triage/:suggestionId/decision` |
| GET | `/api/v1/tickets/:id/ai/triage/:suggestionId/preview` |
| GET | `/api/v1/tickets/:id/events` |
| GET | `/api/v1/tickets/:id/macros/:macroId/render` |
| GET | `/api/v1/tickets/:id/messages` |
| POST | `/api/v1/tickets/:id/messages` |
<!-- api:end -->

## Frozen socket events

<!-- socket:start -->
| Direction | Event |
|---|---|
| client → server | `ticket.join` |
| client → server | `ticket.leave` |
| client → server | `presence.heartbeat` |
| server → client | `presence.changed` |
| server → client | `session.ended` |
| server → client | `ticket.event` |
<!-- socket:end -->

## Release commands

| Command | What it does |
|---|---|
| `pnpm seed` | Creates collections and indexes and upserts the demo workspaces, accounts, macros, SLA settings and 400 synthetic tickets; a rerun changes nothing. |
| `pnpm demo:reset` | Drops the database and seeds it again, so a demo that visitors changed starts over. The password is checked before anything is dropped. Refused with `NODE_ENV=production`, and for a database that is not on this machine unless you add `-- --allow-remote`. Exit 0 done, 1 seed failed, 2 refused or usage error. |
| `pnpm changelog` | Rewrites `CHANGELOG.md` from the `--no-ff` merges on `main`, one entry per merged branch; merges after the newest `v*` tag go under the version in `VERSION`. |
| `pnpm demo:smoke --web <url>` | Read-only smoke test of a deployed demo (health, headers, version, demo sign-in, queue, realtime handshake, sign-out); password from `DEMO_SMOKE_PASSWORD`. Exit 0 passed, 1 a check failed, 2 usage error. See [public demo](../operations/public-demo.md). |
| `pnpm test:scripts` | Unit tests of the release scripts (`node:test`). |

Cutting a release: set the version in `VERSION` and the workspace
`package.json` files, merge the release branch, run `pnpm changelog` on
`main`, commit the result and tag the merge as `v<version>`.

## v1.1 backlog

Planned work that is not part of v1:

- Job states in the web UI (the API already reports them) and retry from the console.
- Load test of the queue and reports at 50,000 tickets per workspace.
- Evaluation of triage suggestions and reply drafts against labelled fixtures with a real model.
- Dependency, container and secret scanning in CI.
- Exported OpenTelemetry traces and metrics with an SLO dashboard.
- Privacy and data-retention notice, incident playbook and a rehearsed Redis outage.
- Onboarding tour and polished empty, loading and error states.
- Customer-facing portal and outbound email delivery.
