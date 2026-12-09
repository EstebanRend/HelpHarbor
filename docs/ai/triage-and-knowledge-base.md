# Knowledge base and triage suggestions

Two pieces of week 7: knowledge-base articles that go through review before
anyone else sees them, and triage suggestions (category, priority, language)
that never change a ticket by themselves.

## Knowledge-base articles

An article is a series of numbered versions. Only the newest one can change.

```mermaid
stateDiagram-v2
  [*] --> draft: create (kb:draft)
  draft --> draft: save
  draft --> in_review: submit (kb:draft)
  in_review --> draft: return with a note (kb:publish)
  in_review --> published: publish (kb:publish, not the last editor)
  published --> superseded: a newer version is published
```

- **Saving a published article** starts version N+1 as a draft. Version N
  stays published, and stays the only one agents (and later the AI) can read,
  until N+1 is published.
- **Four eyes:** whoever edited a version last may not publish it (409
  `reviewer_is_author`); another lead or admin has to. They may still return it.
- **Concurrency:** every write needs `If-Match` with the article's `ETag`
  (`"<id>.<version>"`). A stale tag gets 409 `version_conflict` with the latest
  article; a missing one gets 428. Head and version documents change in one
  transaction.
- **Visibility:** people without `kb:draft` (agents) only see articles with a
  published version, with the published title and text; drafts answer 404, as
  do other workspaces' articles. Version history is for `kb:draft` only.

| Method | Path | Who |
|---|---|---|
| `GET` | `/api/v1/kb/articles?status=&q=` | everyone (agents: published only) |
| `GET` | `/api/v1/kb/articles/{id}` | everyone (agents: published only) |
| `GET` | `/api/v1/kb/articles/{id}/versions[/{n}]` | `kb:draft` |
| `POST` | `/api/v1/kb/articles` | `kb:draft` |
| `PUT` | `/api/v1/kb/articles/{id}/draft` | `kb:draft` |
| `POST` | `/api/v1/kb/articles/{id}/submit` | `kb:draft` |
| `POST` | `/api/v1/kb/articles/{id}/return` `{ note }` | `kb:publish` |
| `POST` | `/api/v1/kb/articles/{id}/publish` | `kb:publish` |

The console's `/kb` pages have a Markdown editor with a live preview and the
version history. Markdown is parsed into data and rendered as React elements
(headings, lists, quotes, code, bold, italic, http/https/mailto links); HTML
in an article is shown as text and `javascript:` links stay plain text.

## Triage suggestions

`POST /api/v1/tickets/{id}/ai/triage` (agents and up) stores a `queued`
suggestion and returns 202 with its job ID; while one is queued, asking again
returns that one (200). `GET` on the same path lists the ticket's last 20
suggestions. Closed tickets answer 409 `ticket_closed`.

The job (BullMQ queue `ai-triage`, job ID = the suggestion's `jobId`):

1. Reads the subject and the first customer message and masks personal data:
   email addresses → `[email]`, 13–19-digit numbers passing the Luhn check →
   `[card]`, 7–15-digit phone-like numbers → `[phone]`. The text is cut to
   4,000 characters and wrapped in `<ticket>` tags (tags inside it are
   defused).
2. Tries the keyword rules in order; the first match decides:

   | Rule | Category | Priority | Matches (lower-cased) |
   |---|---|---|---|
   | `TRIAGE-SEC-01` | security | urgent | hacked, phishing, unauthorised access/login, data breach, compromised |
   | `TRIAGE-URGENT-01` | outage | urgent | outage, "is down", service unavailable, 502/503/504 errors |
   | `TRIAGE-URGENT-02` | account_access | high | cannot / can't / unable to log in or sign in, locked out, reset link not arriving |
   | `TRIAGE-CANCEL-01` | cancellation | normal | cancel my subscription/plan/account, close my account, downgrade |
   | `TRIAGE-BILL-01` | billing | normal | invoice, refund, charged twice, receipt, billing |

3. Otherwise sends the masked text to the AI provider with prompt
   `triage.v1`, which lists the eight allowed categories and the exact JSON
   shape and says the ticket is untrusted data. The answer must pass
   `TriageModelOutputSchema` (no extra fields, priority from the ticket
   priorities, confidence 0–1, 1–3 reasons) and name an allowed category.
4. Stores the result as `pending` with model ID, prompt version, token counts
   and latency — or as `failed` with one of `model_unavailable`, `timeout`,
   `invalid_output`, `unknown_category`, `ai_disabled`. Only the newest
   request's pending suggestion stays pending; older ones become `superseded`.

The job never writes to the ticket. Accepting or rejecting a suggestion (and
previewing its SLA consequence) is the next step in the console.

### Providers

`AI_PROVIDER` picks the adapter behind the `AiProvider` interface:

- `mock` (default): deterministic keyword scoring, no network or keys; CI and
  demos use it.
- `hosted`: any OpenAI-compatible chat-completions API (`AI_BASE_URL`,
  `AI_MODEL`, `AI_API_KEY`), JSON mode at temperature 0.
- `local`: the same protocol against a model server on your network, no key.
- `off`: rules only; other tickets get `ai_disabled`.

Adapters return the model's JSON unvalidated; validation always happens in
`TriageService`, so a provider can't bypass the allowlist. Errors never carry
ticket text, and the model has no tools: its output can't act on anything.
