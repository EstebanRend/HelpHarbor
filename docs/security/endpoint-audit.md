# Endpoint audit

Every HTTP route and socket event of the API, with the check that guards it.
The routes table is generated from the decorators the global guards read and
is kept equal to the code by `apps/api/src/security/route-audit.spec.ts`; a
new route without an access rule, or with one this page does not list, fails
CI. After a reviewed change, rewrite the table with
`ROUTE_AUDIT_WRITE=1 pnpm --filter @helpharbor/api exec jest src/security`.

## How a request is checked

Global guards run in this order on every route:

1. `SessionGuard` — a live session cookie, unless the route is `public`.
2. `CsrfGuard` — on writes: the web origin and the session's `x-csrf-token`.
3. `TenantGuard` — a current membership in the session's active workspace,
   unless the route is `public` or `session`.
4. `RolesGuard` — the role's permission for `permission:*` routes. **Deny by
   default:** a route behind the session that declares no rule is refused
   with 403 (`authz.undeclared_route` is logged), so a forgotten decorator
   cannot open an endpoint to every role.
5. `RateLimitGuard` — the limits below. It runs last, so requests the other
   guards refuse never count against a workspace's budget.

Tenant data is reached only through `TenantScopedCollection`, which refuses
filters without `tenantId`; the tenant always comes from the session, never
from the path or body. Other workspaces' records answer 404, like missing ones.

| Access | Meaning |
|---|---|
| `public` | No session. Only the three routes in the allowlist of the audit spec. |
| `session` | Signed in, no workspace needed (auth routes only). |
| `member` | Any role in the active workspace (`@AnyMember()`). |
| `permission:<name>` | The role in the active workspace has the permission (matrix in `packages/contracts/src/permissions.ts`). |

## Routes

<!-- routes:start -->
| Method | Path | Access | Rate limit | Route guards |
|---|---|---|---|---|
| POST | `/api/v1/auth/login` | `public` | `login` | - |
| POST | `/api/v1/auth/logout` | `session` | - | - |
| GET | `/api/v1/auth/session` | `session` | - | - |
| POST | `/api/v1/auth/switch-tenant` | `session` | - | - |
| GET | `/api/v1/health` | `public` | - | - |
| POST | `/api/v1/inbound/email` | `public` | `inbound` | `InboundSignatureGuard` |
| GET | `/api/v1/jobs` | `permission:jobs:manage` | - | - |
| GET | `/api/v1/jobs/:jobId` | `permission:tickets:read` | - | - |
| POST | `/api/v1/jobs/:jobId/retry` | `permission:jobs:manage` | - | - |
| GET | `/api/v1/kb/articles` | `permission:tickets:read` | - | - |
| POST | `/api/v1/kb/articles` | `permission:kb:draft` | - | - |
| GET | `/api/v1/kb/articles/:id` | `permission:tickets:read` | - | - |
| PUT | `/api/v1/kb/articles/:id/draft` | `permission:kb:draft` | - | - |
| POST | `/api/v1/kb/articles/:id/publish` | `permission:kb:publish` | - | - |
| POST | `/api/v1/kb/articles/:id/return` | `permission:kb:publish` | - | - |
| POST | `/api/v1/kb/articles/:id/submit` | `permission:kb:draft` | - | - |
| GET | `/api/v1/kb/articles/:id/versions` | `permission:kb:draft` | - | - |
| GET | `/api/v1/kb/articles/:id/versions/:number` | `permission:kb:draft` | - | - |
| GET | `/api/v1/macros` | `permission:tickets:read` | - | - |
| POST | `/api/v1/macros` | `permission:macros:manage` | - | - |
| DELETE | `/api/v1/macros/:id` | `permission:macros:manage` | - | - |
| GET | `/api/v1/macros/:id` | `permission:tickets:read` | - | - |
| PUT | `/api/v1/macros/:id` | `permission:macros:manage` | - | - |
| GET | `/api/v1/reports/kb-gaps` | `permission:reports:read` | - | - |
| GET | `/api/v1/reports/sla` | `permission:reports:read` | - | - |
| GET | `/api/v1/reports/sla/reconciliation` | `permission:reports:read` | - | - |
| GET | `/api/v1/sla/calendar` | `permission:tickets:read` | - | - |
| PUT | `/api/v1/sla/calendar` | `permission:sla:manage` | - | - |
| GET | `/api/v1/sla/policies` | `permission:tickets:read` | - | - |
| PUT | `/api/v1/sla/policies/:priority` | `permission:sla:manage` | - | - |
| GET | `/api/v1/tenant` | `member` | - | - |
| GET | `/api/v1/tenant/assignees` | `permission:tickets:read` | - | - |
| GET | `/api/v1/tenant/members` | `permission:members:manage` | - | - |
| GET | `/api/v1/tickets` | `permission:tickets:read` | - | - |
| GET | `/api/v1/tickets/:id` | `permission:tickets:read` | - | - |
| PATCH | `/api/v1/tickets/:id` | `permission:tickets:reply` | - | - |
| GET | `/api/v1/tickets/:id/ai/drafts` | `permission:tickets:read` | - | - |
| POST | `/api/v1/tickets/:id/ai/drafts` | `permission:tickets:reply` | `ai` | - |
| GET | `/api/v1/tickets/:id/ai/triage` | `permission:tickets:read` | - | - |
| POST | `/api/v1/tickets/:id/ai/triage` | `permission:tickets:reply` | `ai` | - |
| POST | `/api/v1/tickets/:id/ai/triage/:suggestionId/decision` | `permission:tickets:reply` | - | - |
| GET | `/api/v1/tickets/:id/ai/triage/:suggestionId/preview` | `permission:tickets:read` | - | - |
| GET | `/api/v1/tickets/:id/events` | `permission:tickets:read` | - | - |
| GET | `/api/v1/tickets/:id/macros/:macroId/render` | `permission:tickets:reply` | - | - |
| GET | `/api/v1/tickets/:id/messages` | `permission:tickets:read` | - | - |
| POST | `/api/v1/tickets/:id/messages` | `permission:tickets:reply` | - | - |
<!-- routes:end -->

## Realtime events

The Socket.IO handshake at `/api/v1/realtime` checks the browser `Origin`,
the session cookie, the user and a membership with `tickets:read` in the
active workspace; sockets only join their own workspace's room.

| Event | Check |
|---|---|
| `ticket.join` | Session re-checked; the ticket must belong to the socket's workspace (others answer `not_found`); at most 20 rooms. |
| `ticket.leave` | Only rooms the socket joined. |
| `presence.heartbeat` | Only joined tickets (`not_joined`); session re-checked at most once a minute, `session.ended` + disconnect when it ended. |

Each socket may send 30 events per 10 seconds; more are answered with
`rate_limited` and run nothing.

## Rate limits and AI budgets

Fixed windows, counted in Redis (`RATE_LIMIT_STORE=redis`, shared by every
API instance) or in memory. Refusals are 429 with a `Retry-After` header and
`retryAfterSeconds` beside the error. If the counter store is unreachable,
requests are let through and `rate_limit.store_error` is logged: limits protect
capacity and cost, not data.

| Limit | Key | Default | Setting | Code |
|---|---|---|---|---|
| Sign-in attempts | client address | 30 / minute | `RATE_LIMIT_LOGIN_PER_MINUTE` | `rate_limited` |
| Failed sign-ins | account (SHA-256 of the email) | 10 / 15 minutes, then every attempt is refused before the password is checked | `RATE_LIMIT_LOGIN_FAILURES_PER_ACCOUNT` | `login_throttled` |
| Writes (non-GET) | signed-in user | 300 / minute | `RATE_LIMIT_WRITES_PER_MINUTE` | `rate_limited` |
| Inbound email webhook | client address | 600 / minute | `RATE_LIMIT_INBOUND_PER_MINUTE` | `rate_limited` |
| AI requests (triage, reply drafts) | workspace | 30 / minute | `AI_REQUESTS_PER_MINUTE` | `rate_limited` |
| AI daily budget | workspace, UTC day | 2,000 / day | `AI_DAILY_REQUEST_BUDGET` | `ai_budget_exhausted` |

Every limit is off (0) when `NODE_ENV=test`; set them explicitly to test them.
The client address is the socket address unless `TRUST_PROXY_HOPS` says how
many proxies in front of the API append to `X-Forwarded-For`. Behind the
Next.js `/api/*` proxy the API sees the web server's address, so set
`TRUST_PROXY_HOPS=1` there (2 when another load balancer sits in front of the
web app); a higher value than the real number of proxies lets clients pick
their own address.

### AI circuit breaker

Hosted and local model adapters sit behind a breaker: after
`AI_BREAKER_FAILURES` (5) consecutive outages or timeouts it opens for
`AI_BREAKER_COOLDOWN_MS` (30 s). While open, AI calls fail at once with
`model_unavailable` — the same manual fallback agents get during an outage —
without reaching the provider; then one trial call decides whether it closes.
Invalid model output does not count (the provider answered). State is per API
process; `ai.circuit_opened` / `ai.circuit_closed` are logged.

## Tracing

The API follows W3C Trace Context. A valid `traceparent` from the caller is
joined (else a new trace starts), the request gets its own span, and
`traceresponse` names it. Every JSON log line carries `traceId` and `spanId`
beside `requestId`; queued triage jobs run in a child span of the request that
queued them, and calls to the model and embeddings API send `traceparent`, so
one trace ID ties a request, its jobs and its AI calls together.

## Gaps found and fixed in this audit (2026-12-16)

- No rate limits anywhere: unlimited password guessing on `POST /auth/login`
  and unlimited model calls per workspace. Fixed by the limits above.
- A route with no access rule was open to every role of the workspace
  (`GET /tenant` relied on that). Now refused by default; `GET /tenant` says
  `@AnyMember()`.
- Socket events had no per-socket limit; joins and heartbeats hit MongoDB and
  Redis on every event. Now 30 per 10 seconds.
- Express used the socket address only, so per-address limits behind a proxy
  would have counted every user as one. `TRUST_PROXY_HOPS` added.

Not yet done: an exported OpenTelemetry pipeline and SLO dashboard (log lines
carry the trace IDs today), dependency/container/secret scanning in CI.
