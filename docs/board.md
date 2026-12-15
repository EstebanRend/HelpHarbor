# 12-week board

Status: `todo` · `doing` · `done`. Updated at the end of each week together with the risks for the next one.

| Week | Theme | Outcome | Status |
|---|---|---|---|
| 01 | Product definition & workspace bootstrap | Monorepo runs Next.js, NestJS, a MongoDB replica set and Redis locally; CI green | done |
| 02 | Tenancy, authentication & roles | Two synthetic tenants with server-enforced isolation and role tests | done |
| 03 | Tickets, messages & inbound ingestion | Signed, idempotent webhook creates threaded tickets exactly once | done |
| 04 | Replies, audit trail & SLA engine start | Replies and notes with `If-Match`; status machine; pure SLA engine with golden fixtures | done |
| 05 | SLA policies, macros & breach checks | Calendar editor, policy snapshots, breach events emitted exactly once | done |
| 06 | Realtime presence & collision detection | Socket.IO rooms, Redis presence, "replying" banner, outbox relay | done |
| 07 | Knowledge base & suggested triage | Versioned articles; rule-first triage with a mock provider, agent confirms | done |
| 08 | Jobs, observability & staging | Retries and dead-letter queue, structured logs, staging environment | in progress (staging IaC + runbook written; first apply, job states in the UI open) |
| 09 | Cited reply drafts | Hybrid retrieval with tenant filter, citation validator, draft panel | in progress (retrieval, drafts and isolation tests done; fixture evaluation open) |
| 10 | Reports & KB gaps | SLA aggregations, daily rollups, KB gap report, safe CSV export | done except the 50k-ticket load test |
| 11 | Security hardening | Tenant/role audit, rate limits, abuse suite, backup restore | todo |
| 12 | Release | Release candidate, public demo with monitoring, case study | todo |

## Week 01 checklist

- [x] Product charter, personas, SLA glossary
- [x] ADR 0001: Next.js + NestJS split
- [x] pnpm + Turborepo workspace and Next.js App Router shell with agent console placeholder
- [x] NestJS API with versioned health endpoint and config validation
- [x] MongoDB single-node replica set and Redis in Compose
- [x] Shared `contracts` package with Zod schemas
- [x] Local startup documentation (`scripts/dev.sh`, `docs/setup.md`)
- [x] CI: lint, typecheck, test and build, plus a Compose transaction check

## Week 02 checklist

- [x] Tenants, users and memberships with JSON Schema validators and unique indexes; two seeded tenants
- [x] Session login: httpOnly `SameSite=Lax` cookie, argon2id, hashed session tokens, idle and absolute expiry
- [x] CSRF: origin check plus a per-session synchronizer token on every state-changing request
- [x] `SessionGuard`, `CsrfGuard`, `TenantGuard`, `RolesGuard`; repositories reject filters without a concrete `tenantId`
- [x] Next.js sign-in, workspace switcher, role-aware navigation and expired-session redirect
- [x] Cross-tenant and role-matrix tests for every row of the persona matrix
- [x] Identity threat model and demo-account notes; masked emails in logs
- [x] Playwright login and forbidden-access E2E in CI

## Week 03 checklist

- [x] Customers, tickets, messages, ticket events and outbox with validators; per-tenant ticket counter
- [x] HMAC-signed inbound webhook; idempotent by `(tenantId, Message-ID)`; threading by reply token and headers in one transaction
- [x] Queue and detail endpoints with keyset cursor pagination and `ETag`
- [x] Agent queue and conversation view with public/internal separation
- [x] Duplicate, bad-signature, out-of-order and HTML-sanitization tests through the UI; threading rules and sample payloads
- [x] 400 deterministic synthetic tickets across three tenants; identical reseed

## Week 04 checklist

- [x] Reply and internal-note commands with idempotency keys and `If-Match`; stale version → 409 with the latest messages
- [x] Status machine with reopen window (`TICKET_REOPEN_WINDOW_DAYS`) and closed immutability
- [x] Assignment and priority changes with append-only audit events
- [x] Reply composer, properties panel and ticket timeline
- [x] Concurrent-reply, invalid-transition and closed-ticket tests; lifecycle and macro docs
- [x] Macros with server-side variable rendering; reply E2E test
- [x] Pure `sla-engine` with golden fixtures; calendar and policy APIs; policy snapshot on new tickets

## Week 05 checklist

- [x] SLA clocks on tickets: pause/resume/stop/restart wired into status changes, replies and inbound mail; re-target on priority change
- [x] SLA badges in the queue and properties pane, paused state, calendar editor with due-time preview
- [x] Tests for DST weeks, holiday edges and policy/calendar edits that must not rewrite existing tickets
- [x] SLA formulas, assumptions and worked examples documented
- [x] BullMQ breach-check job; each breach recorded exactly once (unique index + transaction), covered with overlapping runs

## Week 06 checklist

- [x] Socket.IO gateway on the API server: session-cookie handshake, Origin check, workspace and ticket rooms
- [x] Redis-backed presence with TTL heartbeats and the Socket.IO Redis adapter for several API instances
- [x] Outbox relay with leased claims: committed changes reach the workspace room at least once with a stable `eventId`
- [x] Live queue updates and the "replying" collision banner; stale-draft notice in the composer
- [x] Tests for room authorization, reconnect refetch and duplicate event suppression
- [x] Delivery guarantees documented; 500 concurrent sockets benchmarked with hardware and results recorded

## Week 10 checklist

- [x] SLA metrics per local day from the event log: first response, resolution, breaches (`docs/reports/metrics.md`)
- [x] Daily rollup job with digests; reconciliation of rollups against the event log
- [x] KB gap report grouping no-coverage drafts and unanswered questions
- [x] Reports dashboard with accessible chart summaries and safe CSV export (`/reports`, `/reports/export`)
- [ ] Load test of queue and reports at 50k tickets; indexes from explain plans

## Risks

- The toolchain (Node, pnpm, Docker) must be available to verify the workspace end to end.
- MongoDB Search and Vector Search on a laptop depend on the `mongodb/mongodb-atlas-local` image; confirm its current status when the Compose stack is added.
