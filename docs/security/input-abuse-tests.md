# Input abuse tests

`apps/api/test/input-abuse.e2e.spec.ts` sends hostile input through the real
API (NestJS app on an in-memory MongoDB replica set) and checks that every
request ends in a 2xx or a 4xx error envelope, never a 5xx, writes nothing it
should not, and hands stored text back as inert JSON strings. It runs with the
rest of the API tests (`pnpm --filter @helpharbor/api test`).

| Area | What is sent | Expected |
|---|---|---|
| XSS in email HTML | 26 inbound HTML bodies: script/style/iframe/object/embed/form/svg/math, event handlers, `javascript:`/`vbscript:`/`data:` and obfuscated links, protocol-relative and relative links, `<base>`, meta refresh, tracking pixels, comment-split and nested tags, `srcdoc`, `target`/`rel` overrides | Stored `bodyHtml` keeps only the formatting allowlist; links only absolute `http(s)`/`mailto`, always `rel="noopener noreferrer nofollow" target="_blank"`; script/style contents never reach `bodyText` |
| MongoDB operator injection | Operator objects (`$gt`, `$ne`, `$regex`, `$in`, `$where`, `$set`) and arrays in login, ticket updates and query strings; a forged keyset cursor carrying an operator; operator-shaped path ids; `__proto__`/`constructor.prototype` keys | 400 `validation_failed` / `invalid_cursor`, 404 for ids; no session cookie, no session or ticket change, no prototype pollution; KB search treats `.*`, `^`, `[` literally |
| Oversized and malformed payloads | Bodies over the 100 KB JSON limit, replies over the 20,000-character limit, 40,000-deep arrays, truncated/trailing/scalar JSON, lone surrogates, form/text/multipart bodies, huge or non-integer page sizes | 413 `payload_too_large` before any password check, 400 with field paths, 415 `unsupported_media_type`; nothing stored |
| Injection strings | 16 strings (markup, SQL, operator JSON, template syntax `{{ }}`/`${}`/`<%= %>`, spreadsheet formulas, CRLF header injection, NUL, bidi and zero-width characters, path traversal, percent-encoded payloads) as reply bodies and inbound subjects; template syntax inside a customer's name rendered through a macro; macro templates reaching for `constructor`, `__proto__`, `process.env` | Stored and returned byte for byte as text (no HTML for staff replies); customer data is never expanded as a template; unknown macro variables refused |
| Responses | Unknown routes and unparsable bodies; any response | Error messages are fixed texts that never quote the path or body; `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, `Referrer-Policy: no-referrer`, no `X-Powered-By` |

## Fixes made by this suite

- **Relative links in customer mail** (`<a href="/reset">`, or any link under
  a `<base>` tag) survived sanitizing and resolved against the console's own
  origin. Only absolute `http(s)://` and `mailto:` links keep their `href` now.
- **Form and text bodies were accepted.** Express also parsed
  `application/x-www-form-urlencoded`, so `POST /api/v1/auth/login` signed in
  from a plain form post — the request type a cross-site `<form>` can send
  without a CORS preflight. Every body-carrying request must now be
  `application/json`; others get 415 before any parser reads them.
- **Error messages echoed input.** Framework 404s answered
  `Cannot GET /api/v1/<path>` and JSON parse errors quoted a slice of the body.
  Framework and parser errors now carry fixed messages per status; API errors
  (`ApiError`) keep their own wording.
- **No hardening headers.** API responses now send the headers listed above,
  and Express no longer advertises itself.

## Not covered here

- The web console's rendering is covered by its own tests: email HTML is shown
  in an empty-sandbox iframe with its own CSP, KB Markdown by a parser that
  builds React elements (no raw HTML).
- Socket events are validated by schema and rate-limited; see
  `apps/api/test/realtime.e2e.spec.ts`.
