# Business-hours clock

How HelpHarbor counts SLA time. The rules live in `packages/sla-engine`, a pure TypeScript package (no I/O, no dependencies beyond the runtime's `Intl` time-zone data) used by the API, the breach-check job and the web app's due-time preview. Terms are defined in the [glossary](glossary.md).

The expected results in [`packages/sla-engine/fixtures/golden.json`](../../packages/sla-engine/fixtures/golden.json) were worked out by hand from this page before the engine was written. If the engine and a golden case disagree, the engine is wrong unless this page changes in the same commit.

## Calendar

```json
{
  "timeZone": "Europe/Madrid",
  "weekly": { "mon": [{ "start": "09:00", "end": "18:00" }], "fri": [{ "start": "09:00", "end": "14:00" }] },
  "holidays": ["2026-12-25"]
}
```

- `timeZone` is an IANA name the runtime knows (`Europe/Madrid`, `America/New_York`, `UTC`). Fixed offsets such as `+01:00` are refused: they ignore daylight saving time.
- `weekly` lists up to 6 windows per weekday as local `HH:MM` times; `end` may be `24:00`. Windows on one day may touch (`12:00` end, `12:00` start) but not overlap. A missing day is closed.
- `holidays` are local dates (`YYYY-MM-DD`, at most 500) with no business time at all.
- The week must hold at least 120 business minutes, so every target finds a due time (see *Limits*).

`calendarIssues(calendar)` returns every problem as `{ path, code, message }` (`weekly.mon.1 overlapping_windows`, `holidays.0 invalid_date`, …), in a stable order. The API sends them back as 422 `invalid_calendar`.

## Rules

1. **Windows are local wall-clock time.** Each local date's windows are turned into UTC instants with that date's offset. 09:00–18:00 stays 09:00–18:00 local in summer and winter; in UTC it moves by an hour.
2. **Business time is real elapsed time inside a window.** A window that spans a clock change is shorter or longer that day: 00:00–24:00 lasts 23 hours on the spring Sunday and 25 hours on the autumn Sunday.
3. **Skipped wall time** (clocks go forward): a boundary that does not exist is read with the offset in force before the change, which lands as far after the gap as it was into it. In Madrid on 29 March 2026, 02:30 becomes 03:30 CEST (01:30 UTC).
4. **Repeated wall time** (clocks go back): the first occurrence. In Madrid on 25 October 2026, 02:30 is 02:30 CEST (00:30 UTC).
5. **Adding N business minutes** from a start instant walks forward through the windows from that instant, skipping holidays and closed days. Reaching N exactly at a window's end returns that end: Friday 17:30 + 30 minutes is Friday 18:00, not Monday 09:00. A start outside hours counts from the next opening. Seconds are kept.
6. **Counting business minutes** between two instants sums the overlap of `[from, to)` with every window.

## Clock

A ticket's clock is `running`, `paused` or `stopped` and carries the business time consumed before its current running stretch:

| Change | When | Effect |
|---|---|---|
| `startClock(at)` | ticket received | running from `at`, nothing consumed |
| `pauseClock` | status → `pending_customer` / `on_hold` | adds the stretch's business time, stops counting |
| `resumeClock` | customer reply, status back to `open` | counts again from `at` |
| `stopClock` | target met (first public reply, solved) | consumed time frozen |
| `restartClock` | solved ticket reopened | counts again, **keeping** consumed time |

Changes must arrive in time order (`ClockError` otherwise); repeating a pause or resume is a no-op.

`targetStatus(calendar, clock, targetMinutes, at)` reports `consumedMs`, `remainingMs` (negative once exceeded), `dueAt` and `breached`:

- `dueAt` = start of the running stretch + (target − consumed before it), using rule 5. It is null while paused or stopped (it depends on when the clock runs again) and when the target was already exceeded before the current stretch.
- `breached` = consumed > target, **or** a running clock past its `dueAt`. A ticket due at 18:00 and still unanswered at 18:30 is breached even though no business time passed after 18:00.

## Formulas

All durations are business milliseconds on the ticket's own calendar version; `B(a, b)` is the business time in `[a, b)` (rule 6) and `add(t, d)` is rule 5.

| Quantity | Formula |
|---|---|
| consumed at `t` (running) | `consumedMs + B(since, t)` |
| consumed (paused / stopped) | `consumedMs`, frozen at `since` |
| due time (running, not yet used up) | `add(since, target − consumedMs)` |
| due time (paused / stopped) | none |
| breached at `t` | consumed at `t` > target, or running and `t` > due time |
| breach instant | the due time it had; `t` itself when a priority change gives a target that is already used up |
| next check | earliest due time of a running target with no recorded breach |

Exactly at the due time is not a breach.

## Snapshots and live clocks

When a ticket is received, the API reads the workspace's current calendar version and the policy version for the ticket's priority inside the ingestion transaction and stores on the ticket:

```text
sla: { priority, policyVersion, calendarVersion, firstResponseMins, resolutionMins,
       startedAt, firstResponseDueAt, resolutionDueAt,
       firstResponse: { targetMins, clock: { state, consumedMs, since }, dueAt, breachedAt },
       resolution:    { … same … } }
slaNextCheckAt
```

`firstResponseDueAt` / `resolutionDueAt` stay as the due times given on arrival; the live ones are on the targets. `ticket.created` events carry `{ priority, policyVersion, calendarVersion }`. Calendars and policies are append-only version histories (`sla_calendars`, `sla_policies`); saving one inserts the next version and never edits an older one, so existing tickets keep their terms. A workspace without a calendar, or without a policy for the priority, starts tickets with `sla: null`. A stored calendar the engine can no longer use (for example a time zone removed from the runtime's tz database) is logged and the ticket starts with `sla: null` rather than losing the email.

### What moves the clocks

Every ticket command (reply, note, property change, inbound customer mail) applies its SLA change in its own transaction, after first recording any breach that already happened (`apps/api/src/sla/sla-clocks.ts`):

| Ticket change | First response | Resolution |
|---|---|---|
| status → `pending_customer` / `on_hold` | paused | paused |
| status → `open` from a paused status (agent or customer reply) | resumed | resumed |
| first **public** agent reply (internal notes don't count) | stopped (met if within target) | — |
| status → `solved` | stopped | stopped |
| `solved` → `open` (reopened by staff or the customer) | stays stopped | runs again, keeping the time used |
| status → `closed` | stopped | stopped |
| priority change | re-targeted | re-targeted |

**Priority change.** The ticket takes the new priority's *current* policy version: targets change, business time already used is kept, the calendar version, `startedAt` and the arrival due times stay, and recorded breaches stay recorded. The history gets an `sla.retargeted` event (`from`/`to` priority, both policy versions). A shorter target that is already used up breaches at the moment of the change. If the new priority has no policy, the old targets stay.

**Policy and calendar edits** never touch existing tickets — only a priority change moves a ticket to a newer policy, and nothing moves it to a newer calendar.

### Breaches, exactly once

A missed target is recorded as one `sla_breaches` row (unique on tenant + ticket + target), one `sla.breached` ticket event (actor HelpHarbor, `at` = breach instant) and, from the job, one `sla.breached` outbox entry — all in one transaction with the ticket's `breachedAt` marker. Two paths record breaches:

- **Ticket commands**, when a change would hide an overdue target (e.g. solving after the due time).
- **The breach-check job** (`SlaBreachChecker.runOnce`): for each workspace, tickets with `slaNextCheckAt ≤ now` (oldest first, 500 per run) are re-read in a transaction and checked. The job is a BullMQ job scheduler (`sla-breach-check`, every `SLA_BREACH_CHECK_SECONDS`, default 60, `0` = off) on `REDIS_URL`; every API instance upserts the same scheduler and runs one worker.

Why it is exactly once: a target already marked `breachedAt` is skipped; two transactions that both see it unmarked write the same ticket, so MongoDB aborts one and the retry sees the mark; the job's ticket update is conditional on the version it read (a command that got there first already handled the breach); and the unique index refuses any second row regardless. Overlapping runs are covered by tests (six concurrent runs → one row per target).

Recording a breach does **not** bump the ticket's `version`: the API representation (clocks and due times, never `breachedAt`) does not change, so agents' open tabs keep a valid `ETag`. Badges are worked out by the client from the clocks and the current time.

### Badges (web)

| Clock | Badge |
|---|---|
| running, due later | `Due in 3 h` (amber when within an hour or a quarter of the target) |
| running, past due | `Overdue by 25 min` (red) |
| paused | `Paused · 2 h 5 min left` (business time) |
| stopped within target | `Met` |
| stopped over target | `Missed by 15 min` (business time) |

The queue shows first response until it stops, then resolution, then only a miss. Running times count wall-clock time to the due time; paused and stopped ones show business time.

## API

| Method | Path | Who | Notes |
|---|---|---|---|
| `GET` | `/api/v1/sla/calendar` | any member | `{ calendar }` (null before the first save), `ETag: "sla-calendar.<version>"` (`.0` when none) |
| `PUT` | `/api/v1/sla/calendar` | admin (`sla:manage`) | `If-Match` required (428 / 412); stale → 409 `version_conflict` + `latest`; invalid → 422 `invalid_calendar` + `issues`; 201 new version, 200 when identical |
| `GET` | `/api/v1/sla/policies` | any member | current version per priority (`low`, `normal`, `high`, `urgent`), null where unset |
| `PUT` | `/api/v1/sla/policies/{priority}` | admin | `{ firstResponseMins, resolutionMins }`, whole minutes 1–129,600, resolution ≥ first response; `If-Match: "sla-policy.<priority>.<version>"`; same 201/200/409/412/428 rules |

Concurrent saves of the same version: one 201, the rest 409 (unique index on tenant + version).

## Limits

- Targets: 1 to 129,600 business minutes (90 days' worth).
- The engine searches at most 11,500 days ahead (`SEARCH_HORIZON_DAYS`). The slowest valid calendar (120 minutes a week, 500 holidays each closing a whole week) reaches the largest target in about 30 years, so the limit is never hit by valid input; anything else throws `SlaHorizonError` instead of looping.

## Worked examples (from the golden file)

Madrid, Monday–Friday 09:00–18:00, holidays 8 and 25 December.

| Received (local) | Target | Due (local) | Why |
|---|---|---|---|
| Fri 20 Nov 17:30 | 240 min | Mon 23 Nov 12:30 | 30 min Friday, 210 from Monday 09:00 |
| Fri 20 Nov 17:30 | 30 min | Fri 20 Nov 18:00 | reached exactly at closing |
| Mon 7 Dec 17:00 | 120 min | Wed 9 Dec 10:00 | 60 min Monday, Tuesday is a holiday |
| Fri 27 Mar 17:00 CET | 240 min | Mon 30 Mar 12:00 CEST | clocks change on Sunday; Monday still opens at 09:00 local |
| Fri 23 Oct 16:00 CEST | 180 min | Mon 26 Oct 10:00 CET | same in autumn |

New York, 08:00–12:00 and 13:00–17:00, Thanksgiving off: Wednesday 25 November 16:00 + 120 minutes → Friday 27 November 09:00.

### Clocks on a ticket (Madrid, Monday–Friday 09:00–17:00, Tuesday 8 December a holiday; normal = 60 / 480 min)

These are the cases in `apps/api/src/sla/sla-clocks.spec.ts`.

1. Received **Mon 7 Dec 09:00**. First response due 10:00, resolution due 17:00 (the whole Monday). Next check 10:00.
2. **09:30** agent sets *pending customer*: both paused with 30 min used; no due times, nothing to check.
3. Customer replies **Wed 9 Dec 10:00** (Tuesday is a holiday): first response due 10:30 (30 left); resolution has 450 left → 420 to Wednesday 17:00, the last 30 on **Thu 10 Dec 09:30**.
4. Had nobody answered by **10:15** on Monday, the job records the first-response breach **at 10:00** (its due time), once; a reply at 10:30 still stops the clock with 90 min used (`Missed by 30 min`).
5. Priority raised to *urgent* (30 / 120) at **09:20**: 20 min used, first response now due 09:30, resolution 11:00. Raised at **09:45** instead, the 30-minute target is already used up: breached at 09:45.
6. DST: received **Fri 26 Mar 2027 16:00 CET** with a 120-min target → 60 min Friday, Monday opens 09:00 CEST → due **Mon 29 Mar 10:00 CEST** (08:00 UTC). Autumn: Fri 23 Oct 2026 16:00 CEST + 120 → Mon 26 Oct 10:00 CET.

## Calendar editor

`/settings/sla` (admins, `sla:manage`) lists the current target per priority and edits the business calendar: time zone, windows per weekday typed as `09:00–13:00, 14:00–18:00`, holidays one per line. Every keystroke runs the engine's own `calendarIssues`, shown under the field; save is disabled until the draft is clean. The **due-time preview** takes an arrival as local wall time in the calendar's zone (`instantOfWallTime`, same gap/overlap rules as above) and shows each priority's first-response and resolution due times under the *draft*, with the zone abbreviation so DST changes are visible. Saving sends `If-Match`; when someone else saved first, the draft is kept and saving again makes it the next version.
