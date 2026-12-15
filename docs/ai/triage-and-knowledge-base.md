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

The job never writes to the ticket; an agent decides (below).

### Reviewing a suggestion

The console's Properties pane has a **Triage suggestion** panel. *Suggest*
queues a job; while it runs the panel polls. A pending suggestion shows its
category, priority, language and confidence as chips, where it came from (a
rule ID or the model with its prompt version), the reasons, and what
accepting would do to the SLA:

`GET /api/v1/tickets/{id}/ai/triage/{suggestionId}/preview` computes, now and
without writing anything, the ticket's SLA terms under the suggested
priority's current policy (business time already used is kept, as for any
priority change) next to the current terms, plus `breachesNow`: targets that
would already be missed and get recorded as breached the moment the agent
accepts. It also says whether the ticket changed after the job read it
(`ticketChanged`).

`POST /api/v1/tickets/{id}/ai/triage/{suggestionId}/decision`:

| Body | Needs | Does |
|---|---|---|
| `{ "decision": "accept" }` | `If-Match` with the ticket's `ETag` | Sets the suggested priority through the normal ticket update (priority event, SLA re-targeting, outbox) and marks the suggestion `accepted`, in one transaction. When the ticket already has that priority, only the suggestion changes (`appliedPriority: false`). |
| `{ "decision": "reject", "reason"?: "…" }` | nothing | Marks the suggestion `rejected` with the optional reason (≤ 200 characters). The ticket is not touched. |

A suggestion is decided once: anything not `pending` (accepted, rejected,
superseded, failed, queued) answers 409 `suggestion_not_pending` with the
suggestion as it is now. A stale `If-Match` answers 409 `version_conflict`
with the latest ticket, and nothing is decided. Of two agents deciding at the
same time, one wins. Tickets have no category field yet, so accepting applies
the priority only; category and language stay on the suggestion for
reporting.

### Failure cases

Covered by `apps/api/test/kb-triage.e2e.spec.ts`: provider outage and timeout
(`model_unavailable`, `timeout`), output outside the schema (unknown
priority, confidence above 1, no or over-long reasons, plain text, extra
fields such as `actions`) → `invalid_output`, a category outside the
allowlist → `unknown_category`, and a ticket that tries to close the
`<ticket>` wrapper and give orders (the tag is defused and the text stays
data). In every case the ticket stays as it was.

Model outages, timeouts and `invalid_output` are first retried by the job
(`JOB_MAX_ATTEMPTS`, exponential backoff); only the last attempt stores the
failure, and agents then triage by hand. A job that keeps breaking for any
other reason is dead-lettered and its suggestion fails with `job_failed`
(see `docs/operations/jobs-and-logging.md`).

### Baseline on labelled tickets

`apps/api/fixtures/triage/labelled-tickets.json` holds 150 fictional tickets
(19 or 18 per category; English, Spanish, German, French and Portuguese),
each labelled by hand with category, priority and language. `triage-eval.ts`
runs them through exactly the job's decision (masking, rules, then the
provider) and `triage-eval.spec.ts` checks the result against
`fixtures/triage/baseline.json` and the table below, so they can't drift.
The numbers are for the deterministic mock, not a real model: they measure
the rules and give a floor to compare a hosted or local model against (run
`evaluateTriage` with that provider).

<!-- triage-baseline:start -->
Pipeline: rules, then `mock` / `mock-triage-1`, prompt `triage.v1`, labels v1, 150 tickets.

| Measure | Correct | Rate |
|---|---|---|
| Category | 101 / 150 | 67.3 % |
| Priority | 73 / 150 | 48.7 % |
| Language | 61 / 150 | 40.7 % |
| Category, decided by rules | 24 / 24 | 100.0 % |
| Category, decided by the model | 77 / 126 | 61.1 % |
| Failed (no suggestion) | 0 / 150 | 0.0 % |

| Category | Labelled | Suggested | Correct | Precision | Recall |
|---|---|---|---|---|---|
| `billing` | 19 | 17 | 15 | 88.2 % | 78.9 % |
| `account_access` | 19 | 16 | 15 | 93.8 % | 78.9 % |
| `outage` | 19 | 11 | 11 | 100.0 % | 57.9 % |
| `bug` | 19 | 11 | 11 | 100.0 % | 57.9 % |
| `how_to` | 19 | 65 | 19 | 29.2 % | 100.0 % |
| `feature_request` | 19 | 13 | 13 | 100.0 % | 68.4 % |
| `security` | 18 | 6 | 6 | 100.0 % | 33.3 % |
| `cancellation` | 18 | 11 | 11 | 100.0 % | 61.1 % |
<!-- triage-baseline:end -->

What it shows: the keyword rules decide 24 of the 150 tickets and get all of
them right; the mock's keyword scoring falls back to `how_to` whenever it
sees no known word, which is where most category mistakes go (security and
outage reports without the rules' exact phrases are the weakest). The
language guess needs three common words of one language, so short tickets
come out `und` and count as wrong. Mistakes are listed per ticket in
`baseline.json` (`categoryMistakes`), for the next rule or prompt change.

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

## Cited reply drafts

An agent asks for a draft from the composer ("Draft a reply"). The draft is
only text: "Insert into reply" copies it, without its markers, into the
composer, where the agent edits and sends it like any reply.

1. **Chunks.** Publishing a version replaces the article's `kb_chunks` with
   chunks of that version in the publish transaction: one run of paragraphs
   per heading section, at most 1,200 characters (`chunkKbArticle`). Drafts,
   versions in review and superseded versions are never chunked, so they can't
   be retrieved.
2. **Embeddings.** Right after publishing, and every
   `KB_EMBED_INTERVAL_SECONDS` in a BullMQ sweep, chunks whose
   `embeddingModel` differs from the configured model are embedded (the mock
   uses `mock-hash-embed-1@256`). Changing `AI_EMBEDDING_MODEL` therefore
   re-embeds every chunk; until then queries ignore vectors of the old model.
   An embedding is only stored for the text hash it was computed from.
3. **Retrieval.** The query is the ticket subject and latest customer message
   with personal data masked. Text ranking (BM25 over accent-folded search
   terms) and vector ranking (cosine) are fused by reciprocal rank; at most
   five chunks are kept. Every query filters on the workspace and published
   status. A chunk counts only if it shares two query terms (one for one- or
   two-term queries) or reaches cosine 0.35. `KB_RETRIEVAL=atlas` runs the same
   fusion over `$search` and `$vectorSearch` results instead (indexes
   `kb_chunks_text` and `kb_chunks_vector`, filtered on `tenantId`, `status`
   and `embeddingModel`); it is not exercised by the local test suite.
4. **No coverage.** Without a relevant chunk, no model is called; the draft
   is stored as `no_coverage` with its query terms for the KB gap report.
5. **Draft and validation.** The model gets prompt `draft.v1` and the chunks as
   numbered `<source>` blocks, all marked as data. Its JSON
   (`{body, unsupportedQuestions}`) is checked by `parseDraftOutput`: a marker
   that names no supplied chunk, or no marker at all, discards the draft as
   `invalid_citation`; statements of four or more words without a marker are
   listed under `uncitedSentences` for the agent. Provider outages, timeouts
   and broken JSON are stored as `failed` with their code.

Each stored draft keeps the cited article versions and chunk text, the
retrieval mode and embedding model, the model ID, prompt version, tokens and
latency. `GET /api/v1/tickets/{id}/ai/drafts` lists the ten newest (staff);
`POST` creates one (`tickets:reply`, 409 `ticket_closed`). Drafts never change
the ticket.

### Trust boundary of drafts

- **Retrieval isolation.** Besides the query filter on `tenantId` and
  `status: "published"`, `KbRetriever.search` drops any candidate of another
  workspace or not published, whatever the database or a search index
  returned. Vectors of another embedding model are never compared; when the
  query can't be embedded, ranking falls back to text only.
- **Injection.** Ticket text, article titles, headings and text are data.
  Anything that could pass for a `<ticket>` or `<source>` tag — closed or not,
  any case or spacing (`< /ticket >`, `<SOURCE marker="9"`) — becomes `[tag]`
  before the prompt is built, so a customer or article can't end its block or
  add a source. Attribute quotes in titles and headings become `'`.
- **Forged citations.** Any marker outside `1…n` (including `[0]` and
  zero-padded numbers past `n`) discards the whole draft, even next to valid
  ones. Look-alikes such as `(1)`, `［1］` or `[1, 2]` are not citations: alone
  they leave the draft uncited (`invalid_citation`), next to a real marker the
  sentence is listed as uncited.

Covered by `apps/api/src/kb/kb-retriever.spec.ts` (fake database returning
foreign, unpublished and other-model chunks), `apps/api/src/ai/draft-prompt.spec.ts`
(tag variants, forged source blocks, PII masking),
`packages/contracts/src/drafts.test.ts` (forged-citation forms) and
`apps/api/test/reply-drafts.e2e.spec.ts` (versions in review and another
workspace's article never reach the model; an injected source block in an
inbound email is not a source, and a model that obeys it is discarded).
