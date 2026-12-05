# Tickets and inbound email

How a simulated email becomes a ticket, and how agents read the queue. No real mailbox is connected: a "mail provider" is anything that can sign and POST JSON to the webhook (tests, scripts, curl).

## Data model

| Collection | Key fields | Rules |
|---|---|---|
| `customers` | `tenantId`, `emailNormalized`, `displayName` | Unique `(tenantId, emailNormalized)`; created on first contact |
| `counters` | `tenantId`, `name: "ticket"`, `seq` | Unique `(tenantId, name)`; incremented inside the ingestion transaction, so numbers start at 1 per workspace and have no gaps |
| `tickets` | `tenantId`, `number`, `status`, `priority`, `customerId`, `assigneeId`, `replyToken`, `version`, `lastActivityAt`, `firstRespondedAt`, `solvedAt` | Unique `(tenantId, number)` and `(tenantId, replyToken)`; `version` goes up on every change |
| `messages` | `tenantId`, `ticketId`, `kind`, `authorType`, `bodyText`, `bodyHtml`, `externalMessageId`, `threadRefs`, `idempotencyKey`, `occurredAt` | Unique `(tenantId, externalMessageId)` for inbound mail and `(tenantId, authorUserId, idempotencyKey)` for agent replies and notes (partial indexes); never updated after insert |
| `ticket_events` | `tenantId`, `ticketId`, `type`, `actor`, `at`, `payload` | Append-only: `ticket.created`, `message.received`, `message.sent`, `note.added`, `ticket.status_changed`, `ticket.priority_changed`, `ticket.assigned` |
| `outbox_events` | `tenantId`, `type`, `aggregateId`, `payload`, `publishedAt` | Written in the same transaction; a relay will publish them to Socket.IO once it exists (`publishedAt` stays null until then) |

Every collection is accessed through `TenantScopedCollection`, so a query without a concrete `tenantId` throws before it reaches MongoDB. `tenantId` leads every compound index.

## Webhook

`POST /api/v1/inbound/email`, `Content-Type: application/json`, at most 100 kB.

```json
{
  "messageId": "<a1.b2@mail.northwind.example>",
  "inReplyTo": "<earlier@mail.northwind.example>",
  "references": ["<earlier@mail.northwind.example>"],
  "from": { "email": "dana.pike@northwind.example", "name": "Dana Pike" },
  "to": "acme-cloud@inbound.helpharbor.example",
  "subject": "Invoice question",
  "text": "Where can I download last month's invoice?",
  "html": "<p>Where can I download last month's invoice?</p>",
  "sentAt": "2026-11-20T09:15:00+01:00"
}
```

`inReplyTo`, `references`, `html` and `from.name` are optional; one of `text` or `html` is required. Unknown fields are rejected, including any attempt to pass a tenant id: the workspace comes only from the recipient address.

### Signature

```
x-helpharbor-signature: t=<unix seconds>,v1=<hex HMAC-SHA256(INBOUND_WEBHOOK_SECRET, "<t>.<raw body>")>
```

- The HMAC covers the timestamp and the exact bytes sent, so re-serializing the JSON breaks it.
- Requests more than `INBOUND_SIGNATURE_TOLERANCE_SECONDS` (default 300) from the server clock are refused, which limits replays of a captured request.
- Several `v1=` values may be sent while rotating secrets; one match is enough.
- The signature is checked before the body is validated. Missing, malformed, expired and wrong signatures all answer the same `401 invalid_signature`; only the server log says which.
- Without `INBOUND_WEBHOOK_SECRET` the endpoint answers `503 inbound_disabled`.

`apps/api/src/inbound/signature.ts` has `signInboundRequest(secret, rawBody)` for senders.

### Responses

| Status | Body / code | When |
|---|---|---|
| 201 | `{ status: "created", ticketId, ticketNumber, messageId, thread }` | First delivery of a Message-ID |
| 200 | same, `status: "duplicate"` | Redelivery of the same email (same content, any key order or signing time) |
| 400 | `validation_failed` / `bad_request` | Body does not match the contract / is not valid JSON |
| 401 | `invalid_signature` | See above |
| 409 | `idempotency_key_reused` | Same Message-ID, different content |
| 413 | `payload_too_large` | Body over 100 kB |
| 415 | `unsupported_media_type` | Not `application/json` |
| 422 | `unknown_recipient` | Recipient is not `<workspace slug>[+token]@INBOUND_EMAIL_DOMAIN`, or the workspace does not exist |
| 503 | `inbound_disabled` | No secret configured |

## Ingestion

One multi-document transaction (`InboundService`), retried by the driver on transient write conflicts:

1. **Dedupe** on `(tenantId, messageId)`. A match with the same content fingerprint (SHA-256 of the key-sorted payload) returns the original result; a different fingerprint is a `409`. Two deliveries racing each other conflict inside the transaction; the loser is retried and takes the duplicate path, so exactly one message is stored.
2. **Customer** upserted by normalized sender email, per workspace.
3. **Thread**, first match wins:
   1. *Reply token*: the recipient is `<slug>+<token>@…` and the token belongs to a ticket of this workspace. Tokens are 128 random bits, so the sender may differ (a colleague replying from another address).
   2. *Headers*: a stored message whose Message-ID is in this email's `In-Reply-To`/`References`, **or** a stored message that lists this email's Message-ID in its own references. The second direction threads a reply that arrived before the message it answers. Header matches only join tickets of the same customer, so a guessed Message-ID cannot inject a message into someone else's conversation.
   3. Otherwise a new ticket.
4. **Ticket**: a new ticket gets the next number, status `new`, priority `normal`, a fresh reply token and `version: 1`. An existing ticket gets `version + 1`, `messageCount + 1` and a later `lastActivityAt`; `pending_customer` and `solved` go back to `open` (with a `ticket.status_changed` event), `on_hold` stays because an agent chose it. A reply to a **closed** ticket starts a follow-up ticket with `followUpOfTicketId` set (`thread: "follow_up"`); closed tickets are never modified.
5. **Message**: plain text always; HTML only after sanitizing (allowlisted formatting tags, links limited to http/https/mailto with `rel="noopener noreferrer nofollow"`, no images, scripts, styles, forms or event handlers). Mail without a text part gets text derived from the HTML.
6. **Events and outbox** for the ticket and the message.

`occurredAt` is the sender's `sentAt`, capped at the time of arrival so a future date cannot pin a ticket to the top of the queue. Conversations are ordered by `occurredAt`, so out-of-order deliveries still read in the order they were written.

### Threading rules at a glance

| Incoming email | Result | `thread` |
|---|---|---|
| To `<slug>@…`, no known Message-ID in its headers | New ticket | `new_ticket` |
| To `<slug>+<token>@…` with the token of a ticket in this workspace | Joins that ticket, whoever sends it | `reply_token` |
| To `<slug>+<token>@…` with a token from another workspace or no ticket | Token ignored; headers or a new ticket | — |
| `In-Reply-To`/`References` names a stored message of the same customer | Joins that ticket | `headers` |
| Same, but the stored message belongs to another customer | New ticket | `new_ticket` |
| A stored message lists this email's Message-ID in its own references (the answer arrived first) | Joins the answer's ticket; shown before it because it was written earlier | `headers` |
| Any match whose ticket is `closed` | New follow-up ticket pointing at the closed one | `follow_up` |
| Same Message-ID and content as a stored email | Nothing stored, original result returned (`200`) | original |
| Same Message-ID, different content | Rejected (`409`) | — |

### Sample payloads

Send these to a local API with `INBOUND_WEBHOOK_SECRET` set in `.env`. The signature covers the exact bytes, so sign the same string you send:

```bash
send() {
  local body=$1 t sig
  t=$(date +%s)
  sig=$(printf '%s.%s' "$t" "$body" | openssl dgst -sha256 -hmac "$INBOUND_WEBHOOK_SECRET" | sed 's/^.* //')
  curl -sS http://localhost:4000/api/v1/inbound/email \
    -H 'content-type: application/json' -H "x-helpharbor-signature: t=$t,v1=$sig" --data-raw "$body"; echo
}

# 1. A new ticket in Acme Cloud
send '{"messageId":"<q1.0001@mail.northwind.example>","from":{"email":"dana.pike@northwind.example","name":"Dana Pike"},"to":"acme-cloud@inbound.helpharbor.example","subject":"Invoice question","text":"Where can I download last month'"'"'s invoice?","sentAt":"2026-12-01T09:15:00+01:00"}'

# 2. The same email again (a provider retry): 200 "duplicate", nothing stored
#    — repeat the command above

# 3. A reply by headers: joins the ticket from 1
send '{"messageId":"<q1.0002@mail.northwind.example>","inReplyTo":"<q1.0001@mail.northwind.example>","references":["<q1.0001@mail.northwind.example>"],"from":{"email":"dana.pike@northwind.example"},"to":"acme-cloud@inbound.helpharbor.example","subject":"Re: Invoice question","text":"Found it, thanks.","sentAt":"2026-12-01T10:02:00+01:00"}'

# 4. HTML mail: the script, image and javascript: link are removed before storing
send '{"messageId":"<q2.0001@mail.bluefjord.example>","from":{"email":"ravi.okoro@bluefjord.example"},"to":"acme-cloud@inbound.helpharbor.example","subject":"Screenshot","html":"<p>See <b>below</b></p><script>alert(1)</script><img src=x onerror=alert(2)><a href=\"javascript:alert(3)\">details</a>","sentAt":"2026-12-01T11:00:00Z"}'
```

To see the out-of-order case, send 3 before 1 (with new Message-IDs): both land on one ticket, and the console shows 1 first because it was written first.

## Agent API

All routes need a session and `tickets:read` (every role has it). The workspace is the session's active one; a ticket id from another workspace, an unknown id and a malformed id all answer `404 not_found`.

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/v1/tickets?view=&cursor=&limit=` | Views `active` (default: new + open), `mine`, `unassigned`, `waiting` (pending_customer + on_hold), `done` (solved + closed), `all`. Newest `lastActivityAt` first, `_id` as tie-breaker. `limit` 1–100, default 25 |
| `GET` | `/api/v1/tickets/{id}` | Ticket with customer; `ETag: "<id>.<version>"`, `Cache-Control: private, no-cache`; `If-None-Match` with the current tag answers `304` |
| `GET` | `/api/v1/tickets/{id}/messages?cursor=&limit=` | Oldest first; `limit` 1–200, default 50. Threading data (Message-IDs, reply token) is never returned |

Cursors are opaque keyset positions (sort value + `_id`) bound to the list they came from: a queue cursor used with another view, or a message cursor used on another ticket, answers `400 invalid_cursor`. Query parameters are validated strictly, so `?view[$ne]=x` or a repeated parameter is a `400`.

### Replies, notes and property changes

| Method | Path | Permission | Notes |
|---|---|---|---|
| `POST` | `/api/v1/tickets/{id}/messages` | `tickets:reply` | `{ kind: "public" \| "internal", bodyText, statusAfter? }`; needs `If-Match` and `Idempotency-Key`. 201 the first time; a retry with the same key and the same command answers 200 with the stored message and `Idempotent-Replayed: true` |
| `PATCH` | `/api/v1/tickets/{id}` | `tickets:reply` (+ `tickets:assign_others` to assign anyone but yourself) | Any of `{ status, priority, assigneeId }`; `assigneeId: null` unassigns. Needs `If-Match`. Only fields that differ are changed; if nothing differs, the ticket and its version stay as they are |
| `GET` | `/api/v1/tickets/{id}/events?cursor=&limit=` | `tickets:read` | Audit history, oldest first, with actor names |
| `GET` | `/api/v1/tenant/assignees` | `tickets:read` | Members a ticket can be assigned to (names and roles, no emails) |

`If-Match` must be the ticket's `ETag` exactly as sent (`"<id>.<version>"`). The response of every command carries the new `ETag`.

| Status | Code | When |
|---|---|---|
| 400 | `idempotency_key_required` / `validation_failed` | No or malformed `Idempotency-Key` (8–128 of `A-Z a-z 0-9 _ . : -`); empty text after trimming; unknown fields |
| 403 | `forbidden` | An agent assigning the ticket to someone else, or taking it from a teammate |
| 404 | `not_found` | Unknown ticket or another workspace's |
| 409 | `version_conflict` | `If-Match` names an older version. The body also has `latest: { ticket, messages }` (the last 20 messages) so the agent can review what changed before sending again |
| 409 | `ticket_closed` | Any reply, note or change to a closed ticket |
| 409 | `invalid_transition` / `reopen_window_expired` | See the status machine below |
| 409 | `idempotency_key_reused` | The key was already used by this agent for a different command |
| 412 | `precondition_failed` | `If-Match` is `*`, weak, a list, or another ticket's tag |
| 422 | `invalid_assignee` | The assignee is not a member of the workspace |
| 428 | `precondition_required` | No `If-Match` |

Each command runs in one transaction: the version check, the message (if any), the ticket update (`version + 1`), one ticket event per change, and outbox entries. A public reply sets `firstRespondedAt` the first time and moves a `new` ticket to `open` unless `statusAfter` says otherwise; notes change nothing but activity time. Idempotency keys belong to one agent; two concurrent retries of the same key store one message and both get its result.

### Status machine

| From | Staff may move to |
|---|---|
| `new` | `open`, `pending_customer`, `on_hold`, `solved` |
| `open` | `pending_customer`, `on_hold`, `solved` |
| `pending_customer` | `open`, `on_hold`, `solved` |
| `on_hold` | `open`, `pending_customer`, `solved` |
| `solved` | `open` (within `TICKET_REOPEN_WINDOW_DAYS`, default 7, of `solvedAt`), `closed` |
| `closed` | nothing — closed tickets are immutable; a customer reply opens a follow-up ticket |

The lifecycle, the conflict rules and how they are tested are explained in [Ticket lifecycle and macros](ticket-lifecycle-and-macros.md).

Nothing moves back to `new`. Tickets solved before `solvedAt` was recorded count the window from their last update. The detail response lists the moves allowed right now in `allowedStatuses`; it can go stale when the window passes while a cached copy is shown, but the `PATCH` always re-checks. Customer replies keep their own rules (see Ingestion).

Because the queue is sorted by activity, a ticket that receives a message while someone is paging can move to an earlier page. Realtime updates, planned for a later week, will tell the console to refetch.

## Agent console

`/console` in the web app reads these endpoints on the server with the agent's session; the browser never calls the API for the queue directly. All state is in the URL, so every view, page and ticket can be linked and reloaded:

| Parameter | Meaning |
|---|---|
| `view` | Queue view (`active` by default) |
| `cursor` | Queue page; "Next page" follows `nextCursor`, "First page" drops it |
| `ticket` | Open ticket |
| `show` | `all` (default), `public` or `internal` messages of the open ticket |
| `messages` | Conversation page for long threads |

Malformed values fall back to the defaults instead of reaching the API. Switching workspace drops the parameters, because ticket ids and cursors belong to the old workspace; an id from another workspace shows "does not exist in the current workspace", the same answer as an unknown id.

Public and internal messages are kept apart: every message says who can see it ("From the customer", "Public reply · sent to the customer", "Internal note · only your team can see this"), internal notes have their own dashed, amber style, and the filter shows either kind on its own with its count.

Under the conversation, the reply composer switches between "Public reply" and "Internal note" (amber, "the customer will not see it"), and can set a status in the same step. A draft keeps one idempotency key until it is sent, so pressing Send again after a timeout cannot post it twice; editing the draft starts a new key. On `version_conflict` the page reloads with the new messages, the draft stays in the box, and a message says what changed. The properties pane edits status (only the allowed moves), priority and assignee — agents see only themselves and the current assignee, and can't change a teammate's assignment — and lists the ticket's history in plain words. Closed tickets show neither composer nor editable fields. The composer's "Macro" picker fills a shared macro in for the open ticket on the server and puts it in the draft for review (see [macros](ticket-lifecycle-and-macros.md#macros)).

Messages show the plain-text body. When an email had HTML, "Show formatted email" opens the sanitized HTML in an iframe with an empty `sandbox` (no scripts, forms, popups or same-origin access) and a `default-src 'none'` Content Security Policy, so even a sanitizer gap could not run code or load remote content. Times are shown in the workspace's time zone.

`apps/e2e/tests/queue.spec.ts` covers views and paging on the seeded data, internal-note labelling and filtering, foreign ticket ids, and four inbound cases through the UI: a redelivered email appears once, a badly signed one never appears, a reply that arrived first is threaded and shown in writing order, and hostile HTML neither runs nor shows up in the formatted view. `apps/e2e/tests/reply.spec.ts` sends a macro reply with its status, turns an internal macro into a note, and replays a stale-tab conflict.
