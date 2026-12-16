# HelpHarbor

**A multi-tenant support desk with an SLA engine and cited reply drafts.** HelpHarbor gives small software teams one shared queue where every ticket carries a deterministic SLA clock, agents can see when someone else is already replying, and suggested replies are built only from the team's own published knowledge-base articles.

> **Status:** early development, following a 7-week roadmap (see below). Weeks 1–3 are in place: workspace tenancy with session sign-in and role checks, signed inbound email that becomes threaded tickets, the agent queue and conversation view, replies, internal notes, macros and an audited status machine, and business-hours SLA clocks that pause, resume and re-target, with badges, a calendar editor and a breach-check job. Realtime presence comes next. The project uses only synthetic companies, customers and tickets; inbound email is a simulated, signed webhook.

## The problem

Small support teams working from a shared inbox run into the same issues:

- two agents reply to the same customer
- urgent tickets miss their response-time promise without anyone noticing
- answers drift away from the documented policy

## Who it's for

- **Workspace admins:** configure SLA policies, business hours and the knowledge base
- **Team leads:** reassign work and review metrics
- **Agents:** work the queue and reply to customers
- **Customers:** submit tickets by email or web form and see public replies only

## Demo workflow

1. A simulated email arrives for the tenant "Acme Cloud" and becomes a ticket with a 4-business-hour first-response SLA
2. Suggested triage proposes category "billing" and priority "high"; the agent confirms
3. The agent opens the draft panel and sees a reply citing two knowledge-base articles
4. A second agent opens the same ticket and sees "Ana is replying"
5. Ana edits and sends; the first-response clock stops
6. The customer replies, the ticket reopens, and the team lead sees it in the breach-risk view

## Planned features

- Workspaces, invitations and roles with strict tenant isolation
- Idempotent inbound message ingestion with threading
- Ticket queue with saved views, cursor pagination and realtime updates
- Ticket detail with public replies, internal notes and an audited timeline
- SLA engine that pauses and resumes by business hours, holidays and "waiting on customer"
- Live "viewing" and "replying" indicators with collision-safe sends
- Macros with server-side variable rendering
- Knowledge base with draft → review → published versions
- Suggested triage (category, language, priority) that an agent must confirm
- Reply drafts citing published articles, never sent automatically
- Customer portal, reports and a knowledge-base gap report

## Tech stack

| Layer | Technology |
|---|---|
| Frontend | Next.js (App Router), React, TypeScript |
| API | NestJS REST API + WebSocket gateway (Socket.IO) |
| Background jobs | NestJS workers on BullMQ |
| Database | MongoDB replica set with Search and Vector Search |
| Cache and queues | Redis |
| Shared contracts | Zod |
| Local environment | Docker Compose |
| CI | GitHub Actions |

## Architecture

Next.js renders the UI only and talks to the NestJS API with the user's session; it never connects to MongoDB, so authorization lives in one place. NestJS owns authentication, tenancy and every write. The SLA engine is a pure TypeScript package shared by the API and the workers. Workers handle ingestion, SLA breach checks, embeddings and model calls, so no model call happens inside an HTTP request.

```mermaid
flowchart LR
    A[Agent / Admin] --> W[Next.js web]
    C[Customer portal] --> W
    W -->|REST + session cookie| API[NestJS API]
    W <-->|Socket.IO tenant rooms| GW[WebSocket gateway]
    E[Simulated email webhook] -->|HMAC signed| API
    API --> M[(MongoDB replica set)]
    API --> R[(Redis: BullMQ, presence, rate limits)]
    R --> J[Job workers]
    J --> M
    J --> AI[Model adapter]
```

### Planned repository layout

```text
helpharbor/
├── apps/web/              # Next.js: agent console, admin, customer portal
├── apps/api/              # NestJS: REST, WebSocket gateway, domain modules
├── workers/jobs/          # BullMQ processors
├── packages/contracts/    # shared Zod schemas
├── packages/sla-engine/   # pure business-hours clock with golden tests
├── packages/ui/           # shared React components
├── infra/                 # Compose, monitoring, staging Terraform
├── tests/                 # end-to-end, contract and load tests
└── docs/                  # architecture decisions, SLA policy, runbooks
```

## Design rules

- Every query is scoped by the tenant from the session, never from the request body.
- Replaying the same inbound message produces exactly one ticket message.
- SLA due times are deterministic and covered by golden tests across business hours, holidays and DST.
- Suggestions and drafts are never sent automatically; a human sender is always recorded.
- Customers never see internal notes or drafts.

## Roadmap

| Week | Focus | Status |
|---|---|---|
| Week 1 | **Product definition & workspace bootstrap** — Add product charter, ADR 0001 and Next.js workspace shell, bootstrap NestJS API, Compose stack and shared contracts | ✅ Done |
| Week 2 | **Tenancy, auth & ticket ingestion** — Add tenants, session login and tenant-scoped guards, add tickets, messages and signed idempotent inbound webhook, add ticket queue and conversation view with synthetic seed | ✅ Done |
| Week 3 | **Replies, audit & SLA engine** — Add replies, notes, status machine and audited assignment, add macros and cover reply conflicts and invalid transitions, add pure business-hours SLA engine with golden fixtures, add SLA badges, calendar editor and breach-check job | ✅ Done |
| Week 4 | **Realtime presence & collision detection** — Add authenticated Socket.IO gateway with Redis presence, add outbox relay, live queue and replying banner | ✅ Done |
| Week 5 | **Knowledge base, triage suggestions & staging** — Add versioned articles, editor and triage suggestion job, add triage suggestion review with failure-case tests, add retries, dead-letter queue, status API and structured logs, provision staging environment with runbook | ✅ Done |
| Week 6 | **Cited reply drafts, reports & KB gaps** — Add article embeddings, hybrid retrieval and cited reply drafts, add SLA aggregations, daily rollups and KB gap report, add reports dashboard and safe CSV export | ✅ Done |
| Week 7 | **Hardening & release** — Audit tenant and role checks, add rate limits and tracing, run input abuse suite and rehearse backup restore, tag release candidate with demo seed and changelog, deploy public demo with monitoring | Planned |

## Getting started

Requirements: Node.js 22+, pnpm (via `corepack enable`) and Docker with Compose.

```bash
git clone <this repository> helpharbor && cd helpharbor
./scripts/dev.sh
```

This creates `.env` from `.env.example`, installs dependencies, starts MongoDB (single-node replica set) and Redis, checks that a MongoDB transaction works, and starts both apps:

- agent console: http://localhost:3000
- API health: http://localhost:4000/api/v1/health

To sign in, set `SEED_DEMO_PASSWORD` in `.env` (12+ characters) and run `pnpm seed` (`pnpm demo:reset` starts a used demo over). It creates three fictional workspaces, Acme Cloud, Globex Hosting and Tidewater Telecom, each with an admin, a lead and two agents, and 400 deterministic synthetic tickets to work through; for example `marta.admin@acme-cloud.example` (admin) or `ana.agent@acme-cloud.example` (agent in two workspaces).

Run the same checks as CI with `./scripts/dev.sh check` (lint, typecheck, tests, build). Environment variables, seed data and troubleshooting are described in [docs/setup.md](docs/setup.md); sessions, CSRF, guards and tenant scoping in [docs/auth-and-tenancy.md](docs/auth-and-tenancy.md); the signed inbound email webhook, threading and the ticket API in [docs/tickets-and-inbound.md](docs/tickets-and-inbound.md); the ticket lifecycle, concurrent edits and reply macros in [docs/ticket-lifecycle-and-macros.md](docs/ticket-lifecycle-and-macros.md); live updates, their delivery guarantees and the socket benchmark in [docs/realtime/delivery-guarantees.md](docs/realtime/delivery-guarantees.md); knowledge-base review and triage suggestions in [docs/ai/triage-and-knowledge-base.md](docs/ai/triage-and-knowledge-base.md); job retries and structured logs in [docs/operations/jobs-and-logging.md](docs/operations/jobs-and-logging.md); report metric definitions, daily rollups and the KB gap report in [docs/reports/metrics.md](docs/reports/metrics.md); container images, the staging Terraform and its runbook (deploy, index check, rollback) in [docs/operations/staging.md](docs/operations/staging.md); the public demo, its nightly reset and the smoke-test monitor in [docs/operations/public-demo.md](docs/operations/public-demo.md); backups and the restore drill in [docs/operations/backup-and-restore.md](docs/operations/backup-and-restore.md); the input abuse suite in [docs/security/input-abuse-tests.md](docs/security/input-abuse-tests.md); the frozen v1 scope, release commands and v1.1 backlog in [docs/release/v1-scope.md](docs/release/v1-scope.md), and the changes per merged branch in [CHANGELOG.md](CHANGELOG.md).
