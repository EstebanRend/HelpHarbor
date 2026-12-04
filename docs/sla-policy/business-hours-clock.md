# Business-hours clock

How HelpHarbor counts SLA time. The rules live in `packages/sla-engine`, a pure TypeScript package (no I/O, no dependencies beyond the runtime's `Intl` time-zone data) used by the API and, later, the breach-check worker. Terms are defined in the [glossary](glossary.md).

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

| Change | When (wired into ticket commands next) | Effect |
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

## Snapshots

When a ticket is received, the API reads the workspace's current calendar version and the policy version for the ticket's priority inside the ingestion transaction and stores on the ticket:

```text
sla: { priority, policyVersion, calendarVersion, firstResponseMins, resolutionMins,
       startedAt, firstResponseDueAt, resolutionDueAt }
```

`ticket.created` events carry `{ priority, policyVersion, calendarVersion }` so the clock can be replayed later against those exact versions. Calendars and policies are append-only version histories (`sla_calendars`, `sla_policies`); saving one inserts the next version and never edits an older one, so existing tickets keep their terms. A workspace without a calendar, or without a policy for the priority, starts tickets with `sla: null`. A stored calendar the engine can no longer use (for example a time zone removed from the runtime's tz database) is logged and the ticket starts with `sla: null` rather than losing the email.

Not yet: pausing/resuming the stored clock on status changes, re-targeting after a priority change, and breach events. They come with the SLA badges and the breach-check job.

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
