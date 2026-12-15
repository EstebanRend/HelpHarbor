# Reports: SLA metrics, daily rollups and KB gaps

Leads and admins (`reports:read`) see how the team meets its SLA and which
questions the knowledge base can't answer. Agents get `403 forbidden` on every
report route. All routes take `from` and `to` as local dates of the workspace
(`YYYY-MM-DD`, both included, at most 92 days) and answer with
`Cache-Control: no-store`.

| Route | Answer |
|---|---|
| `GET /api/v1/reports/sla?from&to` | Metrics per local day and totals for the period |
| `GET /api/v1/reports/sla/reconciliation?from&to` | Each stored daily rollup compared with the event log as it is now |
| `GET /api/v1/reports/kb-gaps?from&to` | Topics of reply drafts the knowledge base couldn't support |

Malformed, impossible (`2026-02-30`), reversed or too long periods, repeated
parameters and unknown parameters are `400 validation_failed`.

## Days

A day is a calendar date in the workspace's time zone (`tenants.timezone`,
UTC if it's unusable): from local midnight to the next local midnight. Days
with a clock change are 23 or 25 hours long, and an event belongs to the day
its local time falls on. The workspace time zone is not the SLA calendar's
time zone; the two are usually the same, but reports never read the calendar.

## SLA metrics (metrics version 1)

Every number comes from the append-only `ticket_events` log, never from the
ticket documents, so any period can be recomputed and checked.

| Metric | Event | Counted on the day of | Value |
|---|---|---|---|
| Tickets created | `ticket.created` | the event | count |
| First response | earliest `message.sent` of the ticket (public agent reply; internal notes don't count) | the reply | seconds from `ticket.created` |
| Resolution | earliest `ticket.status_changed` to `solved` | the solve | seconds from `ticket.created` |
| First-response / resolution breaches | `sla.breached` with `payload.to` = target | the instant the target ran out (`at`), not when the breach was noticed | count |

- Durations are wall-clock time, whole seconds, never negative (a reply
  stamped before the receipt counts as 0). Business-hours compliance is
  already in the breach counts; the SLA clocks themselves stay on the tickets.
- A ticket received before the period still counts on the day it was answered
  or solved; a reply before the period makes a later reply not the first one.
- A reopened and solved-again ticket keeps its first resolution. Closing
  doesn't count: a ticket is always solved before it is closed.
- A ticket without a `ticket.created` event has no start, so it has no
  durations (its breaches still count).
- `medianMins` and `p90Mins` are nearest-rank percentiles (the smallest value
  with at least 50 % / 90 % of the values at or below it), in minutes with
  one decimal, `null` without data. Totals take the percentile over every
  duration in the period, not over daily medians.

`src/reports/sla-metrics.spec.ts` checks these rules against a hand-worked
event log around the end of summer time in Madrid (a 25-hour day), and
`test/reports.e2e.spec.ts` stores the same log as real events and reads it
back through the API.

## Daily rollups

A BullMQ job (`REPORT_ROLLUP_INTERVAL_SECONDS`, default 900; 0 turns it off)
stores the metrics of each workspace's last `REPORT_ROLLUP_LOOKBACK_DAYS`
(default 7) complete local days in `report_daily_rollups`, one document per
workspace and date (unique index) with the sorted durations, the breach
counts and a SHA-256 digest of them.

- Each run recomputes those days from the log and rewrites only days whose
  digest changed, so a breach noticed late or a replayed event reaches the
  rollup on the next run. Runs are idempotent and safe to overlap.
- `GET /reports/sla` uses a rollup for a day when one exists for the current
  workspace time zone and metrics version; every other day (today, days the job
  hasn't reached, all days after a time-zone change) is computed from the log
  for that request. Each day says which with `source: "rollup" | "live"`.
- A rollup older than the lookback window is never rewritten. If an event
  lands in such a day, the report keeps the stored value; reconciliation shows
  the drift.

## Reconciliation

`GET /reports/sla/reconciliation` recomputes the period from the log and
compares each day with its stored rollup: `match`, `mismatch` (with the fields
that differ, e.g. `breaches.resolution`) or `missing`. It writes nothing.
A mismatch inside the lookback window disappears after the next rollup run.

## Knowledge-base gaps

The gap report reads the reply drafts requested in the period (newest 5,000;
`truncated` says when there were more) and groups two kinds of signal:

- **no coverage**: no published article was relevant, so no draft was
  written; the signal is the draft's stored query terms;
- **unanswered**: a question a written draft listed as not answered by its
  sources; the signal is that question's terms.

Signals are taken oldest first. Each joins the existing group whose label (its
ten most frequent terms) it shares most terms with — at least two (one when
either side has a single term), and either three or half of the smaller set —
or starts a new group. Groups are sorted by distinct tickets. Each shows its
five most frequent terms, counts per kind, first and last time seen and up to
five ticket numbers, newest first.

Only terms and ticket numbers leave the API: no ticket text, question text or
customer data. Query terms come from text that was masked before retrieval,
and terms with digits (order numbers, card fragments) and the mask
placeholders `email`, `card` and `phone` are dropped.

## Dashboard and CSV export

`/reports` in the web console (nav entry **Reports**, leads and admins) shows
one period at a time, chosen with two date fields and kept in the URL
(`?from=&to=`). Without a period it shows the last 28 complete local days;
a period the API would refuse (impossible date, reversed, longer than 92 days)
falls back to that default with a notice. Agents see a short note instead of
data, and the API answers their report requests with 403 either way.

- **SLA performance**: tiles for tickets received, median first response,
  median resolution and missed targets, each with its count and 90th
  percentile in words; a bar chart of tickets received per day with a red
  mark on days with a missed target. The chart's caption states the same
  facts in a sentence (total, busiest day, missed targets and on how many
  days) and is the chart's accessible name; every figure is also in the
  "Daily figures" table, which says for each day whether it came from a
  rollup or was computed live.
- **Rollup check**: the reconciliation summary, with the differing fields of
  each mismatched day.
- **Knowledge-base gaps**: the gap groups as a table (terms, tickets, no
  article, unanswered, last seen, example ticket numbers).

`GET /reports/export?kind=sla|kb-gaps&from&to` (web app) downloads the same
figures as CSV (`helpharbor-<kind>-<from>-to-<to>.csv`, `no-store`,
`nosniff`). The web app only formats what the API returns, so the API's
`reports:read` check applies (403 for agents, 401 signed out); an unknown kind
or invalid period is 400.

| File | Columns |
|---|---|
| SLA | `date`, `tickets_created`, `first_response_count`, `first_response_median_mins`, `first_response_p90_mins`, `resolution_count`, `resolution_median_mins`, `resolution_p90_mins`, `first_response_breaches`, `resolution_breaches`, `source`; one row per day, then a `total` row with the period totals |
| KB gaps | `topic` (terms, space-separated), `tickets`, `no_coverage`, `unanswered`, `first_seen_at`, `last_seen_at`, `example_tickets` (`#42 #17`) |

CSV rules: UTF-8 with a byte-order mark, CRLF line ends, every text cell
quoted with doubled quotes, numbers unquoted, missing values empty. A text
cell that starts with `=`, `+`, `-`, `@`, a tab or a carriage return (also
after leading spaces) gets a leading `'`, so a spreadsheet shows it as text
instead of running it as a formula. Gap terms come from customer questions,
so this matters there. `apps/web/src/lib/reports.test.ts` covers these rules
and that the total row equals the report's totals.

## Known limits

- Dropping the mask placeholders also drops a genuine "email" or "phone"
  topic from gap labels.
- Grouping compares words, not meaning: the same question asked with no
  shared words forms two groups.
- Drafts have no reject action yet, so rejected drafts can't feed the gap
  report.
- Live days read every relevant event of the period's tickets; the queue and
  reports have not been load-tested at 50,000 tickets yet, so no indexes were
  added from explain plans for them.
- The dashboard chart shows tickets received only; durations are in the tiles
  and the daily table, not drawn.
- Exports cover one period of at most 92 days, like the reports.
