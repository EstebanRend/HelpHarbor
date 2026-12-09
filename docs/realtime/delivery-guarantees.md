# Realtime: delivery guarantees and socket benchmark

The console gets live updates over Socket.IO at `/api/v1/realtime`. This page
states what a client can rely on, what it can't, and how the gateway behaved
with 500 concurrent sockets on a development machine.

## What travels over the socket

| Event | Direction | Room | Content |
|---|---|---|---|
| `ticket.event` | API → client | workspace (`tenant:<id>`) | `eventId`, `type`, `ticketId`, `ticketVersion`, `occurredAt` — no message text, no customer data |
| `presence.changed` | API → client | ticket (`ticket:<tenant>:<ticket>`) | viewers of one ticket: name, `viewing`/`replying`, since |
| `session.ended` | API → client | one socket | reason code, then the API disconnects |
| `ticket.join`, `ticket.leave`, `presence.heartbeat` | client → API | — | acknowledged with `{ ok }` or `{ ok: false, error }` |

A `ticket.event` is a **change notice, not the change**. The client refetches
the ticket or its queue by ID through the HTTP API, which applies the normal
session, tenant and role checks. Nothing a socket receives can show a user data
the HTTP API would not.

## Guarantees

### Change notices: at least once, per committed change

1. Every command that changes a ticket (inbound mail, reply, note, status,
   priority, assignee, SLA breach) writes its outbox entries **in the same
   MongoDB transaction** as the change. An event exists exactly when its change
   committed; a rolled-back command leaves none.
2. The `OutboxRelay` in each API instance polls every
   `REALTIME_RELAY_INTERVAL_MS` (default 500 ms). It claims the oldest
   unpublished entries one by one (`claimedBy` + `claimedUntil`, 30 s lease),
   emits each to its workspace room in `createdAt` order, then sets
   `publishedAt` only on entries it still holds.
3. If an instance dies after emitting but before marking, its lease expires and
   another instance emits the same entries again **with the same `eventId`**.
   Two live instances never hold the same claim at once.
4. With `REALTIME_REDIS=true` the Socket.IO Redis adapter carries room
   broadcasts between instances, so a socket gets the event whichever instance
   it is connected to.

So for a connected socket: every committed change produces a notice at least
once, normally once. Clients must treat `eventId` as the deduplication key.

### What is *not* guaranteed

| Not guaranteed | Why | What the client does instead |
|---|---|---|
| Delivery to a socket that was disconnected | Socket.IO doesn't buffer for absent clients; the relay emits once per claim | Refetch after every reconnect |
| Delivery while the tab is hidden being acted on at once | The console defers work for hidden tabs | Refresh when the tab becomes visible, if anything arrived |
| Global order across tickets or workspaces | Commands commit concurrently; `createdAt` order is per relay pass | Never apply notices as deltas — refetch the current state |
| Exactly once | See step 3 above | Drop repeated `eventId`s |
| Latency bound | Polling adds up to one interval; a redelivery after a crash waits for the 30 s lease | The HTTP API stays the source of truth |
| Presence accuracy beyond the TTL | Presence entries expire after `REALTIME_PRESENCE_TTL_SECONDS` (30 s) without a heartbeat | The banner is advisory; `If-Match` still refuses stale writes |

### The client contract (as implemented in `LiveConsole`)

- **Dedupe by `eventId`:** `EventDeduper` remembers the last 500 ids.
- **Refetch by ID, never patch:** a notice schedules `router.refresh()`; bursts
  inside 400 ms cause one refresh (`createRefreshScheduler`).
- **Refetch after reconnect:** notices sent while offline are lost, so the
  first `connect` after a disconnect triggers a refresh, and the open ticket
  room is joined again (the server forgets rooms with the old socket).
- **Writes stay safe without the socket:** the composer sends against the
  version its draft started on, so a reply that races a missed notice gets the
  usual `409 version_conflict` with the latest messages.
- **`session.ended`:** `session_expired` sends the user to sign in; the other
  codes (`no_workspace`, `forbidden` — e.g. the workspace was switched in
  another tab or the membership changed) only show a status, and the HTTP
  layer handles the rest.

Tested in `apps/api/test/realtime.e2e.spec.ts` (handshake and room
authorization, session end, relay lease takeover and redelivery with the same
`eventId`, two relays, two instances over Redis), `apps/web/src/lib/live-events.test.ts`
(dedupe, refresh scheduling) and Playwright `apps/e2e/tests/live.spec.ts` (live queue, collision banner,
catch-up after going offline).

## Socket benchmark

`apps/api/scripts/socket-bench.mjs` opens many authenticated staff sockets
against a running API and times four phases per socket:

1. **connect** — WebSocket handshake, including the session, membership and
   `tickets:read` check, in batches (`--batch`, default 50) like a reconnect wave;
2. **join** — `ticket.join` ack (session re-checked, ticket looked up in the
   tenant, presence written, `presence.changed` to the room); all at once;
3. **heartbeat** — `presence.heartbeat` with `replying` on every socket at
   once (each one changes presence, so each is broadcast to its room);
4. **fan-out** — an internal note through the HTTP API per round; time from
   the `201` until every socket received its `ticket.event`.

It prints the machine, the settings and p50/p95/p99/max per phase as JSON, and
exits non-zero if any socket was refused, timed out or dropped.

### Running it

```bash
pnpm seed                                    # demo workspaces and 400 tickets
pnpm --filter @helpharbor/api build
node apps/api/dist/main.js &                 # with REDIS_URL, MONGODB_URI, WEB_ORIGIN…
BENCH_PASSWORD="$SEED_DEMO_PASSWORD" node apps/api/scripts/socket-bench.mjs \
  --api http://localhost:4000 --origin "$WEB_ORIGIN" --sockets 500 --tickets 50 \
  --api-pid "$(pgrep -f 'apps/api/dist/main.js')"
```

The sockets are spread over the four `acme-cloud` demo accounts and 50 tickets
(10 sockets per ticket room). The only data written are the internal notes,
marked `[socket-bench]`, so run it against a disposable database.

### Results (2026-12-09)

**Machine:** shared VPS, 4 vCPUs (AMD Ryzen 9 5950X host), 11 GB RAM, Linux
6.8, Node 22.23.5. One API instance (built, `NODE_ENV=production`) with the
Redis presence store and Redis adapter (Redis 7.0), MongoDB 7.0.24 as a
single-node replica set, and the benchmark client **all on the same machine**,
so client and server compete for the same 4 cores.

500 sockets, 50 tickets, 4 accounts, batches of 50, 5 fan-out rounds.
Times in milliseconds.

| Phase | Relay interval | p50 | p95 | p99 | max |
|---|---|---|---|---|---|
| connect (per socket) | 500 ms | 100 | 151 | 163 | 177 |
| join ack | 500 ms | 849 | 978 | 982 | 997 |
| heartbeat ack | 500 ms | 153 | 211 | 215 | 216 |
| fan-out, per socket | 500 ms | 495 | 506 | 508 | 509 |
| connect (per socket) | 50 ms | 71–85 | 92–148 | 98–165 | 101–171 |
| join ack | 50 ms | 600–728 | 698–875 | 703–884 | 714–892 |
| heartbeat ack | 50 ms | 121–202 | 180–302 | 181–306 | 181–306 |
| fan-out, per socket | 50 ms | 35–42 | 54–59 | 58–62 | 59–63 |

The 50 ms rows are the range over two runs. Other observations:

- All 500 sockets connected and stayed connected in every run; connecting all
  500 took 0.9–1.3 s of wall time.
- API resident memory grew by about 30–75 MB with 500 open sockets
  (107 → 183 MB on a fresh process).
- **Fan-out is dominated by the relay's polling.** With the default 500 ms
  interval each round waited almost a full interval, because the next note
  was written right after the previous pass. With 50 ms the last of 500
  sockets had the notice 45–63 ms after the write committed. The emit itself
  is cheap; lowering the interval costs one indexed outbox query per pass.
- **Join is the slowest phase** because 500 joins arrive in the same instant
  and each re-checks the session (MongoDB), looks the ticket up and writes
  presence (Redis), then broadcasts `presence.changed` to a room that grows
  as it fills. In the console a tab joins one ticket when it opens it, so a
  real wave is spread over seconds.

### Limits of this measurement

- Client and server shared the machine; a separate load generator would show
  lower server latencies.
- One API instance only. The two-instance path over the Redis adapter is
  covered for correctness by the e2e tests, not measured here.
- WebSocket transport only; the HTTP long-polling fallback was not measured.
- No browser rendering: the console's 400 ms refresh debounce and the
  `router.refresh()` round trip come on top of the fan-out time.
