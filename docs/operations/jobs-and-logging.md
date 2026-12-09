# Background jobs and structured logs

Triage runs as a background job. Every job of a workspace has a record in
`job_runs`, readable through `/api/v1/jobs`, and every attempt writes one
structured log line.

## Lifecycle

```mermaid
stateDiagram-v2
  [*] --> queued: triage requested
  queued --> running: worker picks it up
  running --> completed: result stored
  running --> retrying: retryable error, attempts left
  retrying --> running: after the backoff
  running --> dead_letter: attempts used up, or error not worth retrying
  dead_letter --> queued: lead/admin retries
```

| Setting | Default | Meaning |
|---|---|---|
| `JOB_MAX_ATTEMPTS` | 3 | Attempts per job (1–10), and again after each manual retry |
| `JOB_BACKOFF_MS` | 5000 | Wait before attempt 2; attempt *n + 1* waits `JOB_BACKOFF_MS × 2^(n−1)` |

With `AI_TRIAGE_QUEUE=bullmq` the attempts and backoff are BullMQ's
(`attempts`, `backoff: exponential`), and any API instance's worker may run
the next attempt. With `inline` (tests, single-process demos) the attempts
run back to back inside the request.

## What is retried

| Error | Recorded code | Retried? | After the last attempt |
|---|---|---|---|
| Model unreachable or answering with an HTTP error | `model_unavailable` | yes | suggestion `failed` with that code; job `completed` (manual triage) |
| No answer within `AI_TIMEOUT_MS` | `timeout` | yes | same |
| Answer outside the schema | `invalid_output` | yes | same |
| Category outside the allowlist, AI off | — | no: stored at once | — |
| Ticket or suggestion gone | `not_found` | no | job `dead_letter`, suggestion `job_failed` |
| Database unreachable | `database_unavailable` | yes | job `dead_letter`, suggestion `job_failed` |
| Anything else (a bug) | `internal_error` | yes | job `dead_letter`, suggestion `job_failed` |

A model that keeps failing is not a broken job: the job ends `completed`
and the suggestion carries the model's failure code, which the console
explains. Only unexpected errors reach the dead-letter list. A dead-lettered
suggestion is `failed`, so the ticket is free for a new triage request.

Job records and log lines keep **codes only**. Error messages are dropped
because they can quote what the job was reading (ticket text).

## Status API

| Route | Who | Answer |
|---|---|---|
| `GET /api/v1/jobs/{jobId}` | any staff member of the workspace | the job: `state`, `attempts`/`maxAttempts`, `lastError {code, attempt, at}`, `nextAttemptAt` while retrying, `history` (last 20 attempts with duration and error code), `manualRetries`. Other workspaces' jobs and malformed IDs → 404 |
| `GET /api/v1/jobs?state=&kind=&limit=&cursor=` | lead, admin (`jobs:manage`) | newest first, `limit` 1–100 (25), `nextCursor` for the next page. `?state=dead_letter` is the dead-letter list |
| `POST /api/v1/jobs/{jobId}/retry` | lead, admin | 202 with the job back in `queued` (already finished when inline), fresh attempts, `manualRetries` + 1. 409 `job_not_dead_lettered` (+ `job`) for any other state, including a retry another request already started; 409 `already_queued` when the ticket has triage queued again meanwhile (the job stays dead-lettered) |

The `jobId` is the one `POST /api/v1/tickets/{id}/ai/triage` returns.

## Structured logs

`LOG_FORMAT=json` (the production default) writes one JSON object per line:

```json
{"time":"2026-12-09T18:36:41.512Z","level":"warn","context":"Jobs","requestId":"live-jobs-req-0000","jobId":"triage-6738a1c2e4f5a6b7c8d9e0f1","msg":"job retrying","event":"job.attempt","kind":"ai.triage","tenantId":"6741a0000000000000000001","attempt":1,"maxAttempts":3,"outcome":"retrying","errorCode":"model_unavailable","durationMs":4,"retryInMs":300}
```

- `requestId` comes from the request (`x-request-id` from a proxy, or a new
  UUID echoed back in the response header). It is stored with the job and
  restored in the worker, so the request and every attempt of the job it
  queued can be found with one search.
- `jobId` is set on every line written while a job runs.
- `event: "job.attempt"` lines carry `outcome` (`completed`, `retrying`,
  `dead_letter`), `errorCode`, `errorName` (the error class), `durationMs`
  and `retryInMs`. A manual retry logs `event: "job.retried"` with the user ID.

**Redaction** (`apps/api/src/logging/json-logger.ts`): values of `body`,
`bodyText`, `bodyHtml`, `text`, `html`, `subject`, `input`, `prompt`,
`password`, `token`, `csrfToken`, `cookie`, `authorization`, `secret` and
`apiKey` are replaced by `[redacted]` at any depth; every other string goes
through `maskPii` (e-mail addresses, card numbers, phone numbers), except
identifiers (`id`, `…Id`, `…Ids`, `time`, `level`, `context`, `event`,
`kind`), which are logged as they are. Strings are cut at 2,000 characters.

## Tests

- `apps/api/src/ai/triage.job.spec.ts` — inline retries, fallback on the last
  attempt, dead letter on unexpected and non-retryable errors; with
  `HELPHARBOR_TEST_REDIS_URL`, BullMQ backoff, dead letter and manual retry
  on a real Redis.
- `apps/api/test/jobs.e2e.spec.ts` — the status API, tenant scoping, the
  dead-letter list and its paging, permissions, manual retry and its
  conflicts, codes without messages.
- `apps/api/src/logging/json-logger.spec.ts` — line format, correlation IDs
  across awaits, redaction.
