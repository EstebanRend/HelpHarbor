# Ticket lifecycle and macros

How a ticket moves from the first email to closed, what can change it, what happens when two people change it at once, and how shared reply macros are written and filled in. Endpoint details live in [Tickets and inbound email](tickets-and-inbound.md#agent-api).

## Lifecycle

```mermaid
stateDiagram-v2
    [*] --> new: first email
    new --> open: public reply / agent
    new --> pending_customer
    new --> on_hold
    new --> solved
    open --> pending_customer
    open --> on_hold
    open --> solved
    pending_customer --> open
    pending_customer --> on_hold
    pending_customer --> solved
    on_hold --> open
    on_hold --> pending_customer
    on_hold --> solved
    solved --> open: within the reopen window
    solved --> closed
    closed --> [*]
```

| Status | Meaning | Who is expected to act |
|---|---|---|
| `new` | Arrived, nobody has replied yet | The team |
| `open` | Being worked on | The assignee |
| `pending_customer` | We asked the customer something | The customer; a customer reply moves it back to `open` |
| `on_hold` | Waiting on someone outside the conversation (engineering, a supplier); a customer reply does not change it | The team, once the outside answer arrives |
| `solved` | We believe it is done; a customer reply reopens it | Nobody |
| `closed` | Final; a later customer email starts a follow-up ticket linked to this one | Nobody |

Rules for staff commands, enforced by the API in the same transaction as the change (`statusChangeProblem` in `packages/contracts/src/ticket-commands.ts`); customer emails follow the ingestion rules in [Tickets and inbound email](tickets-and-inbound.md#ingestion):

1. Nothing moves back to `new`; it is only ever the first status.
2. Staff may move `solved → open` only within `TICKET_REOPEN_WINDOW_DAYS` (default 7) of `solvedAt` → otherwise `409 reopen_window_expired`.
3. `closed` accepts nothing: no reply, no note, no status, priority or assignee change → `409 ticket_closed`. This is checked before the version, so a stale tab on a closed ticket hears the reason that matters.
4. Any other move outside the table → `409 invalid_transition`.
5. A refused command leaves no trace: the ticket version, its messages, its events and its outbox entries are exactly as before.

A public reply moves a `new` ticket to `open` unless the agent picked another status for the same step; a note never changes the status. Every change writes one append-only event (`ticket.status_changed` with `from`, `to` and a reason such as `agent_replied`, `reopened_by_agent`, `customer_replied` or `reopened_by_customer`), so the timeline and later SLA calculations can replay the ticket.

### Two people at once

Every reply, note and property change sends `If-Match` with the version the agent saw. Exactly one command can turn version *n* into *n + 1*; every other command that also started from *n* gets `409 version_conflict` with the ticket as it is now and its latest 20 messages. Nothing of the losing command is stored. In the console the page reloads, the draft stays in the box, and a message says what changed ("1 new message arrived"); sending again then works against the new version.

A retry of the *same* draft (same `Idempotency-Key`, same text) is not a conflict: it answers with the stored message, however many copies arrive at once.

Tests: `apps/api/test/ticket-commands.e2e.spec.ts` ("conflicts and refused changes") sends four agents' replies against one version (one stored, three conflicts with the latest messages), races a property change against a reply, walks every status pair against the table above checking that refused moves change nothing, and tries every kind of write on a closed ticket, including retried keys and a stale tab. `apps/e2e/tests/reply.spec.ts` covers the stale-tab case in the browser.

## Macros

A macro is a shared reply template of one workspace: a name, a body with variables, a kind (public reply or internal note) and optionally the status to set with it. Leads and admins manage them (`macros:manage`); every role can list them, and anyone who can reply can fill one in for a ticket.

### Variables

Write a variable as `{{ name }}`; spaces inside the braces are optional.

| Variable | Filled with |
|---|---|
| `customer.name` | The customer's name as stored on the ticket |
| `customer.firstName` | The first word of that name |
| `ticket.number` | The ticket number, without `#` |
| `ticket.subject` | The ticket subject |
| `agent.name` | The display name of the agent filling the macro in |
| `agent.firstName` | The first word of it |
| `workspace.name` | The workspace name |

Template rules (`parseMacroTemplate` in `packages/contracts/src/macros.ts`, used by the API and the seed):

- `{{` always starts a variable. It must be closed by `}}` on the same line and name a variable from the table — names are case-sensitive. Anything else is refused when the macro is saved, with the position: `unknown variable 'customer.email' (at character 4)`.
- There is no escaping, no conditionals, no loops and no filters. A stray `}}` or a single brace is plain text.
- Values are inserted in one pass. A customer called `{{agent.name}}` or a subject containing `{{ workspace.name }}` appears literally; values are never read as template text.
- Bodies are plain text (the reply is sent as text), up to 5,000 characters before filling in. A filled-in macro longer than the reply limit (20,000 characters) is refused with `422 rendered_macro_too_long`.
- Names are unique per workspace, ignoring case and repeated spaces (`409 macro_name_taken`).
- `statusAfter` may be any status except `new`.

### Filling a macro in

`GET /api/v1/tickets/{id}/macros/{macroId}/render` returns the text for that ticket and writes nothing. Every value comes from the database and the session — the request cannot supply any — and the ticket and the macro must both belong to the active workspace, otherwise `404`. A closed ticket answers `409 ticket_closed`. The response is `Cache-Control: no-store`, since it contains customer data. `statusAfterAllowed` says whether the ticket can move to the macro's status right now (for example, `on_hold` from a solved ticket cannot).

The agent then reviews and edits the text in the composer and sends it through the normal reply command, so a macro reply gets the same `If-Match`, idempotency, status machine and audit trail as any other reply. In the console:

- an empty draft takes the macro text; otherwise it is added below what the agent already wrote;
- the composer switches to the macro's kind (public reply or internal note);
- the macro's status is pre-selected only when allowed; otherwise the status is left as it was and a note says why.

### API

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/v1/macros` | `tickets:read` | Sorted by name |
| `GET` | `/api/v1/macros/{id}` | `tickets:read` | `ETag: "<id>.<version>"` |
| `POST` | `/api/v1/macros` | `macros:manage` | `{ name, bodyText, kind?, statusAfter? }` → 201 with `ETag` |
| `PUT` | `/api/v1/macros/{id}` | `macros:manage` | Same body; `If-Match` → 428 / 412 / 409 `version_conflict` with `latest` |
| `DELETE` | `/api/v1/macros/{id}` | `macros:manage` | `If-Match`; 204. Messages already sent keep their text |
| `GET` | `/api/v1/tickets/{id}/macros/{macroId}/render` | `tickets:reply` | See above |

The console has no macro editor yet; leads and admins use the API. `pnpm seed` adds three starter macros to every demo workspace ("Invoice download steps", "Escalated to engineering", "Resolved, closing the loop") once, and leaves them alone on later runs so edits survive a reseed.
