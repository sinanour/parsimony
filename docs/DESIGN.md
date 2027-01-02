# Parsimony — Design

How the system in [`SPEC.md`](SPEC.md) is built.

## 1. Architecture

```
                        ┌──────────────── target host (Docker or Finch) ────────────────┐
 browser ──HTTPS──▶     │ frontend: nginx                 backend: Node ≥ 22             │
  (SPA, access token    │  • TLS, HTTP→HTTPS redirect     • node:http router + zod       │
   in memory; refresh   │  • static SPA (hashed assets)   • node:sqlite ─▶ /data/*.sqlite │
   token in HttpOnly    │  • /api/* ──proxy──────────────▶• JWT auth, roles, audit        │
   cookie)              │  • security headers             • statement parsers (pdfjs)    │
                        │  published: HTTP/HTTPS ports    not published                   │
                        └────────────────────────────────────────────────────────────────┘
```

Without containers (`npm start`), the backend serves the built SPA itself, on `127.0.0.1:3001`.

| Module | Stack |
|---|---|
| `backend-api/` | Node.js (TypeScript run by `tsx`), `node:http` with a small router, `node:sqlite`, `zod`, `jose` (JWT), `nodemailer` (optional), `pdfjs-dist` for reading PDF statements. |
| `web-frontend/` | React 18, Vite, TypeScript, Cloudscape, React Router. |
| `deployment/` | Dockerfiles, nginx config, Compose file; a TypeScript CLI that uses the system `ssh` and `docker`/`finch`. |
| `shared/types.ts` | API types imported by both backend and frontend. |

Why these choices:

* **SQLite via `node:sqlite`** means no native module builds, works the same on macOS, Linux and in Alpine, and keeps the whole dataset in one copyable file.
* **No web framework.** The API surface is small. The ~250-line router in `http.ts` gives per-route access levels, rate-limit buckets and audit hooks in one place, which makes "every route is protected" checkable in a test.
* **scrypt (`node:crypto`) for passwords** rather than bcrypt, again to avoid native modules. Parameters are stored with each hash, so they can be raised later.
* **System `ssh` for deployment**, so operators' keys, agents, jump hosts and `~/.ssh/config` all work, and there's no SSH library to keep patched.

## 2. Backend

### 2.1 Modules

| Path | Responsibility |
|---|---|
| `config.ts` | All settings from the environment, with defaults. Relative paths resolve against the repository root. |
| `db.ts` | `Db` wrapper: `all/get/run/scalar`, boolean→0/1 binding, `tx()` with nested savepoints. FK enforcement off (see SPEC N5). |
| `migrations/NNN_*.sql`, `migrations/NNN_*.ts`, `migrations/index.ts` | Ordered migrations recorded in `schema_migrations`: SQL files, and code migrations (registered in `index.ts`, so the standalone binary bundles them) for data changes SQL can't express. Each runs in a transaction. |
| `http.ts` | Router, `Ctx` (params, query, body, user, client IP, `secure`), error mapping, security headers, static files. |
| `app.ts` | Startup sequence and wiring (below). |
| `auth/passwords.ts` | scrypt hashing (N=2¹⁷, r=8, p=1), timing-safe verification, dummy hash for unknown emails. |
| `auth/tokens.ts` | JWT signing/verification (HS256), secret loading/generation, reset-token fingerprints. |
| `auth/service.ts` | Users, sessions, sign-in, refresh rotation, revocation, setup code, password change/reset, audit log. |
| `auth/rate-limit.ts` | Fixed-window in-memory limiter, and the per-account escalating sign-in lockout. |
| `auth/mailer.ts` | Optional SMTP via nodemailer. |
| `routes/*.ts` | One module per resource. `routes/auth.ts` also holds user administration and the audit log. |
| `services/rules.ts` | The rule engine (§2.5). |
| `services/importer.ts` | Runs the parser, picks the account, flags duplicates, commits. |
| `services/backup.ts` | `VACUUM INTO` snapshots with pruning. |
| `services/profit-and-loss.ts`, `services/profit-and-loss-pdf.ts` | The profit and loss statement and its PDF (§2.8). |
| `services/demo-data.ts` | The fictional dataset used by tests and `npm run demo-data`. |
| `cli/users.ts` | `list`, `create`, `reset-password` and `set-role` from a shell. |
| `services/statements/` | Statement parsing (§2.6): `formats.ts` (the `statement_format` table, validation, matching), `parsers.ts` (card and bank row parsers), `csv.ts`, `pdf-text.ts` (positioned text lines and the cell grid), `pdf-engine.ts` (the generic PDF engine), `pdf-layouts.ts` (the `pdf_layout` table and its validation), `pdf-analyzer.ts` (infers a layout from sample PDFs), `python-compat.ts`, `legacy-date-format.ts` (the former Python-style date formats, for migration 010 and API hints). Date formats themselves are in `shared/date-format.ts`, and a PDF layout's amount number formats in `shared/number-format.ts`, both shared with the web app. |

### 2.2 Startup

1. Load config; a bad value aborts with a one-line message.
2. Open (or create) the database file.
3. If the file already existed, write a backup. **If the backup fails, startup stops before migrating.**
4. Apply pending migrations.
5. Load or generate the JWT secret.
6. Bootstrap: prune expired sessions and old audit entries. If there are no users, create the administrator from `ADMIN_EMAIL`/`ADMIN_PASSWORD`, or generate a setup code and print it.
7. Register routes and listen.

### 2.3 Request pipeline

```
match route → same-origin check (non-GET/HEAD/OPTIONS) → authenticate (Bearer JWT, optional)
            → authorize (route.access vs role) → rate-limit → content-type check (JSON routes)
            → read body (size-limited; only after auth) → handler
            → JSON / Reply → audit (non-GET routes with audit: true)
```

**Same-origin check** (`checkSameOrigin`, every state-changing route including bodyless ones such as
refresh and logout, and the raw statement upload). 403 `CROSS_SITE_REQUEST` when:

1. `Sec-Fetch-Site` is present and not `same-origin` or `none` (`same-site` is refused too). Browsers set
   this header and pages can't forge it, so `same-origin` is accepted without looking further.
2. Otherwise `Origin` is present and is `null`, unparsable, or not this server: it must equal the
   `PUBLIC_URL` origin, or `scheme://host` where scheme comes from `isSecure()` and host from
   `X-Forwarded-Host` (with `TRUST_PROXY=true`) or `Host`. Behind a trusted proxy the scheme isn't
   compared (an outer TLS hop may talk HTTP to nginx), and when the forwarded host has no port (nginx's
   `$host` strips it) only the host name is compared. nginx sends `X-Forwarded-Host $http_host`, which keeps
   the port, so deployments on a non-default port (`https://host:19100`) compare host and port exactly.

Requests with neither header are not from a browser, so they can't carry a victim's cookie, and pass.

**Content type.** Non-raw routes parse JSON only when the body is labelled `application/json` (with
optional parameters) or `application/*+json`; any other type on a declared body, or a non-empty body with
no type, is 415 `UNSUPPORTED_MEDIA_TYPE` before the body is buffered. A cross-site `<form>` can only send
`text/plain`, `application/x-www-form-urlencoded` or `multipart/form-data`, so it can't reach a JSON route
even in a browser without Fetch Metadata or Origin. Raw routes (`{ raw: true }`, statement upload) take
their body as is. Bodyless POSTs need no type.

Not adopted: refusing sign-in while a valid refresh cookie is present (the cookie is `SameSite=Strict`, so
a cross-site login never carries it, and it would block switching accounts), a double-submit token (the
checks above already cover it), and the `__Host-` cookie prefix (it needs `Path=/` and `Secure`, which
conflicts with scoping the cookie to `/api/auth` and with HTTP-only deployments).

Access levels: `public`, `user` (any role), `editor` (EDITOR, ADMINISTRATOR), `admin`. The default is
`user` for GET and `editor` for everything else, so a new write route is protected unless someone opts
out explicitly. Read-only operations that happen to be POSTs (rule preview, dry run) declare
`access: 'user'`. A test walks `router.list()` and asserts every non-public route returns 401 without a token.

**Read-only masking.** Read-only users never receive a full card or bank number (SPEC A3). Numbers hide
in account names ("Visa (4505 …)"), payee account numbers, statement descriptions and confirmations, so
masking is a property of the response, not of individual routes: when the caller is `READ_ONLY` the router
passes every JSON body (and error body) through `redactValue` (`src/redact.ts`). Fields that are account
numbers (`accountNum`, `accountNumbers`, …) are cut to `••••` + their last four characters; in every other
string, any run of at least 7 digits — single spaces or dashes may separate the groups, as in
`0812 3456-789` — becomes `••••` + its last four digits. ISO dates and timestamps, round numbers (the rule
engine's `2000000000` bounds) and JSON numbers (amounts, ids) are left alone. Text `Reply` bodies are
redacted the same way unless the handler did it itself (`Reply.redacted`; the corporate CSV redacts its
cells so amounts stay intact). Only the auth routes, which return the caller's own tokens and no
bookkeeping data, opt out (`redact: false`). So that searches can't confirm masked digits, `q` searches,
the expense category filter, text sorts and rule previews match a read-only user against the redacted text
(`visibleSql()` wraps the column in the `redact_digits()` SQL function `Db` registers). Stored data is never
changed. A test crawls every GET route in `router.list()` as a read-only user and fails on any leaked digits.

Error bodies are `{ error, code, details? }`. Unexpected errors return a generic 500, and the details
go to the server log only.

**Text lengths.** Every persisted free-text field is capped (`TEXT_LIMITS` in `shared/types.ts`, used by
the zod schemas through `requiredText` / `text` / `trimmedOrNull(max)` in `routes/common.ts`, and by the
frontend as input `maxLength`). The caps leave wide headroom over real bank data (longest observed
description 83, category 66, comment 331 characters; rule-written comments are at most ~550). Without them
one editor could store megabyte categories that every user then downloads in `/api/meta`, or long
descriptions and filters that make each rule match count a description-length × filter-length LIKE.
Legacy rows written before the caps are never altered; instead the shared reads ignore them:
`/api/meta` leaves out categories and payee categories longer than the cap and returns account names cut
to it, and match counts (`GET /api/rules`, `/api/rules/:id`) and previews skip rules whose filter, and
expenses whose description, is longer than the cap (such a rule reports 0 matches). Running the rules
still applies them as stored. To find such rows (nothing deletes them automatically):

```sql
SELECT 'expense', expense_idx, length(description), length(category), length(comment) FROM expense
 WHERE length(description) > 500 OR length(category) > 100 OR length(comment) > 2000;
SELECT 'deposit', deposit_idx, length(description), length(comment) FROM deposit
 WHERE length(description) > 500 OR length(comment) > 2000;
SELECT 'rule', expense_categorization_rule_idx, length(description_filter), length(category)
  FROM expense_categorization_rule WHERE length(description_filter) > 200 OR length(category) > 100;
SELECT 'account', account_idx, length(name) FROM account WHERE length(name) > 100;
SELECT 'payee', payee_idx, length(payee), length(payee_category) FROM payee
 WHERE length(payee) > 200 OR length(payee_category) > 100 OR length(account_num) > 64;
```

### 2.4 Authentication

**Tokens.** The access token is an HS256 JWT `{ sub: userId, sk: accessKey, typ: 'access', iat, exp }`
(15 minutes by default). The refresh token is opaque: `<sessionId>.<secret>`. Only `SHA-256(secret)` is
stored, in `user_session.token_hash`. `sk` is the session's `user_session.access_key`, a random value
unrelated to the session id, so an access token (even a leaked, expired one) never reveals any part of the
refresh cookie. Tokens from before migration 007 carried the raw session id as `sid`; they are refused as
`TOKEN_EXPIRED`, which the SPA answers by refreshing with its cookie (sessions without an access key get one
on that refresh).

**Every authenticated request** checks the JWT signature and expiry, that the user exists, and that the
session whose `access_key` is `sk` still exists for that user, hasn't expired and was created strictly after the user's
revocation instant (`user_session.created_ms > app_user.revoked_at_ms`, both epoch milliseconds; the JWT's
whole-second `iat` is too coarse). Revoking a session therefore takes effect immediately, not when the
access token expires. Refresh applies the same session checks and deletes a session that fails them.

**Refresh** (`POST /api/auth/refresh`, cookie only):

| Presented secret matches… | Result |
|---|---|
| `token_hash` | Rotate: new secret, `prev_token_hash ← token_hash`, old hash added to `user_session_superseded` (last 50 kept per session), extend expiry, new cookie + access token. |
| `prev_token_hash`, rotated ≤ 30 s ago | Another tab just rotated: new access token, cookie left alone. |
| `prev_token_hash` rotated longer ago, or a hash in `user_session_superseded` | A copy of an old cookie is in use — treated as token theft: session deleted, `auth.refresh_reuse` audited, 401 `SESSION_REVOKED`. |
| nothing (or no such session) | 401 `SESSION_EXPIRED`; the session is left untouched and nothing is audited. |

Only a matching secret counts against the per-session refresh limit, and only then are expiry and
revocation checked (a dead session is then deleted, 401 `SESSION_EXPIRED`). So the session id alone — the
part of the cookie before the dot — can't end a session, write audit rows in its owner's name, spend its
refresh budget, or tell whether it exists: an unknown id, a wrong secret and an expired or revoked session
all get the same response.

**Sign-out** (`POST /api/auth/logout`) deletes the session (and audits `auth.logout`) only when the cookie's
secret is the session's current one, or its previous one within the 30-second grace window; otherwise it
does nothing. It always answers 204. Sign-out and a failed refresh clear the cookie (`Max-Age=0`) only when
the request carried one.

**Cookie**: `parsimony_refresh`, `HttpOnly; SameSite=Strict; Path=/api/auth`, plus `Secure` when the
request was HTTPS. With `COOKIE_SECURE=auto`, that means the socket is TLS, or `TRUST_PROXY=true` and
`X-Forwarded-Proto: https`.

**Revocation** — `revokeAll(user)` deletes the user's sessions and moves `revoked_at_ms` to now, but
strictly past its previous value and every deleted session's `created_ms`, so nothing created up to that
point is accepted even within the same millisecond. A new session is stamped
`created_ms = max(now, revoked_at_ms + 1)`, so the fresh session a password change (or first-run setup)
issues right after its own revocation works. The legacy `tokens_invalid_before` (seconds) is still written
for older code after a rollback. `revokeAll` is used by sign-out-everywhere, password change and reset,
role change and admin password reset; admin edits and deletion sweep the user's sessions once more after
committing. A new account's `revoked_at_ms` starts at its creation instant, and startup deletes sessions
whose user is gone or that predate its revocation.

**Sign-in** — the account is read, the password verified (scrypt, which yields the event loop), and then,
in one transaction, the account is re-read and the session inserted only if it still exists with the same
`user_id`/`created_at`, the same `password_hash` that was verified and an unchanged `revoked_at_ms`.
Otherwise the sign-in is a 401 (audited as `auth.login_failed`, not counted towards the lockout). A
deletion, password reset or role change therefore either lands first and the sign-in fails, or lands
after and removes the new session. Sign-in doesn't take the per-user lock, so a slow sign-in never delays
an administrator's action.

**Credential writes** — password change, password reset, admin edits (role/password/name), user deletion
and session revocation for one user are serialised by an in-process per-user lock (`auth/locks.ts`) held
across the precondition check, the scrypt hash (which yields the event loop) and the write. Because the
`users` CLI runs in another process, each writer also re-checks inside its write transaction: the row still
exists with the same `user_id` *and* `created_at`; the password hash is still the one that was verified
(`UPDATE … WHERE password_hash = ?`, else 409); a password change refuses (401) if `revoked_at_ms`
moved since the request arrived, and inserts its replacement session in the same transaction so a later
revocation removes it; the last-administrator guard is re-evaluated; and duplicate emails (including a
UNIQUE violation) are 409. `app_user.user_id` is `AUTOINCREMENT` (migration 004), seeded past every id seen
in `app_user`, `user_session` and `audit_log`, so a deleted user's id is never given to someone else.

**First run** — the setup code is 10 characters from a 32-symbol alphabet (~50 bits). It's held in
memory only, compared in constant time, and only accepted while `app_user` is empty.

**Password reset** — a JWT `{ typ: 'reset', sub, pwh }`, where `pwh` is a fingerprint of the current
password hash. Changing the password invalidates every outstanding link. Links use `PUBLIC_URL`, never
the request's Host header, so a forged Host can't redirect a link to an attacker. The feature is
disabled unless both SMTP and `PUBLIC_URL` are configured. The mail is sent asynchronously, so response
time doesn't reveal whether an account exists.

**Rate limits** — per `route.pattern + client IP` for routes marked `limit: 'auth'` (sign-in, setup,
refresh, logout, password endpoints), and per user for everything else. Routes marked `limit: 'heavy'`
(statement parse and commit, rule runs and dry runs, statement-format writes) also count against a much
smaller per-user budget. The client IP is `X-Real-IP`
(set by nginx) when `TRUST_PROXY=true`, otherwise the socket address.

### 2.5 Rule engine

For each rule (ordered by index, filtered by scope):

```sql
UPDATE expense SET category = ?, exemption = ?, comment = ?
WHERE category IS NULL AND description LIKE ? AND amount >= ? AND amount <= ?
  AND account_idx IN (SELECT account_idx FROM account WHERE is_corporate = ?)
```

The filter is wrapped as `%filter%` unless it already contains `%` or `_`. Missing bounds become
±2,000,000,000. The comment is `Automatic Rule (<UTC timestamp>): Category = …, exemption = … where
<predicate with values inlined>`. A dry run executes the same statements inside a transaction and rolls
back, which gives exact first-match-wins counts. Each `UPDATE … RETURNING expense_idx` is the rule's only
pass over the data (the partial index `expense_uncategorized_IDX` limits it to uncategorized rows); the
drill-down list is read back by id. A scope may hold at most `RULES_MAX_PER_SCOPE` rules (default 2,000):
creating one more is refused, and a run over a scope that already holds more is refused rather than half
applied. Runs and dry runs draw on the per-user `heavy` rate limit. An optional test checks byte-for-byte parity with the
original Python categorizer (`LEGACY_CATEGORIZER` + `PARITY_DB`).

### 2.6 Statement import

Statements are parsed in-process from the uploaded bytes; nothing is written to disk.

**Choosing a format.** The `statement_format` table (migration 003, managed on the Statement formats
page) holds one row per file-name pattern and file type. The pattern is optional: an empty one means the
format is only ever chosen by hand, and the unique index skips it (migration 009). Otherwise the active
format whose pattern occurs in the file name (case-insensitive) is used; the longest pattern wins. When none matches, the import page lets the
user pick a format and parses the file again with `formatIdx`, which bypasses the name match. Formats are data:

* **CSV** formats name a row parser and its settings (JSON): rows to skip, the column count (or `null`
  to read a header row and find columns by `headerNames`), zero-based column positions, and date formats
  tried in order.
* **Date formats** (CSV formats, and a PDF layout's period and transaction dates) use Microsoft Excel's
  custom date codes, parsed and compiled by `shared/date-format.ts`: `d`/`dd` day, `m`/`mm` month number,
  `mmm`/`mmmm` month name, `yy`/`yyyy` year, `ddd`/`dddd` weekday, `h`, `mm` (after an hour or before
  seconds, as in Excel), `ss`, `AM/PM` and `A/P` (time and weekday fields are matched and ignored). Codes
  ignore case; text is quoted (`"Date:"`) or escaped (`\T`); other letters, digits and Excel's reserved
  characters (`# ? % @ * _ ; [ ]`) must be quoted. Reading is as lenient as the former strptime: `d` and `dd`
  (`m` and `mm`) both read one or two digits, a space matches any run of whitespace, and two-digit years
  69–99 are 19xx, 00–68 20xx. Each field's pattern is exactly the one strptime used, which is what lets
  migration 010 prove its conversions.
  * `card`: every row is an expense on one account. A separate credit column becomes negative
    expenses, and negative rows mentioning "payment" (card payments) are skipped.
  * `bank`: each row's account number is looked up in `account_num` (spaces removed). Positive amounts
    are deposits, negative are expenses; with separate columns, debits are withdrawals and credits
    deposits. "Payroll Deposit" and "Interest Paid" deposits count as income. "Cheque" descriptions get
    the cheque number. Unknown account numbers produce a warning (last 4 digits only).
* **PDF** formats name a PDF layout by its key (`pdf_layout`, migration 008, managed on the PDF layouts
  page). A layout is metadata only (`PdfLayoutSpec` in `shared/types.ts`, stored as JSON); `pdf-engine.ts`
  reads any statement with it and holds nothing bank-specific. `pdf-text.ts` first rebuilds the text grid:
  pdfjs text runs are grouped into lines with pdfminer's rules (line overlap 0.5, char margin 2.0, word
  margin 0.1), placed into cells by the layout's tab stops (odd/even pages) and into rows by snapping the
  line bottom to a band of `rowSnap` points; text that isn't upright is ignored. A font that states no descent
  (Type 3 fonts, which some banks' statements use throughout) counts as 0, as in pdfminer. The strip characters are
  removed, then each row in turn may (each row keeps the box around its text, in points from the page's
  top-left corner, and the rows that gave the period or a field are reported, for the editor's page preview):
  1. split leading dates back out of the description (`splitMergedDates`; the pattern is built from the
     transaction date format, one date per cell before the description);
  2. clear held description lines (`dayGroups`: anything in the date column);
  3. set statement fields: the last non-empty cell is the value, the label is the cell before it or all
     cells before it joined; `set` rules take the first readable match, `add` rules add to a set value.
     `totals` rules (a line with both totals) are tried first: the values are the debit and credit cells, the
     label comes before the first of them, and a row with the label is then done, so it can't be dated or
     completed as a transaction (it flushes an open one, and clears held lines and, for `everyRow`, the date);
  4. carry the statement period (`<prefix> <start> <separator> <end>`, or `<prefix> <end>` when the
     separator is null), tried with the cells joined by a space and then by nothing; the row is then skipped;
  5. date a transaction: without a year in the format, the period's end year, then its start year,
     whichever lands inside the period (with only an end date, the 334 days up to it: under a year, so the
     year is never ambiguous, and short of it by a month, so a due date after the end isn't dated a year back);
     nothing is dated before the period (and, for bank layouts with an
     account-number rule or account sections, the account number) is found;
  6. complete a transaction when a non-zero amount is seen (`everyRow`: the dated line's description plus
     continuation lines; `dayGroups`: held lines plus the amount line's description). With
     `descriptionAfterAmount` (`everyRow` only) the transaction stays open after its amount and takes the
     description lines below it; it is emitted at the next date, at a line with something in the date column
     or a number in another cell (a total), at a page break, or at the end. Layouts saved before the setting
     existed don't have it, which means off.

  Before all that, with account sections (`accountSections`, bank layouts), a row with a cell matching the
  account number format as a whole is a section heading and nothing else: a new number flushes the open
  transaction, closes the section (its totals are reconciled against its own transactions) and starts the
  next with that number and fresh totals; a repeated number (page headers) continues the section. The format
  compiles from `#`, `?`, escaped literals, optional whitespace and a leading/trailing `*`
  (`shared/pdf-layout-checks.ts`, shared with the editor along with the check for text containing a character
  the layout strips, which becomes a warning on every statement read).

  Completed transactions become rows for the fixed bank (`account, date, description, debit, credit`) or
  card (`date, description, signed amount`) row settings, and are reconciled against any totals read.
  Amount cells are plain numbers (as `float()` reads them), or, when `transactions.amountFormat` is set, read
  with that Excel number format (`shared/number-format.ts`): `0` `#` `?` digit placeholders (mandatory,
  optional, optional padded with a space), `.` and `,` (thousands separators are read whether or not the
  cell has them), up to four sections `positive;negative;zero;text` (one section: negatives have a leading
  `-`; a negative section such as `(0.00)` or `0.00 "CR"` reads as negative; the zero section reads only zero;
  the text section is ignored), quoted or escaped text matched ignoring case, `_x`/`*x` and spaces as optional
  whitespace, `[Red]` ignored, `[$€-…]` as text, and `General`. Formats that can't be read back (percent,
  scaling commas, fractions, scientific, conditions, a negative section identical to the positive one) are
  refused. With a format the row parser gets the number read (`"28.30 CR"` → `-28.3`), not the cell's text.
  Each section is one bounded number between literals, anchored, and cells over 40 characters are rejected
  first. A stored format that no longer parses is never run: amounts are read as plain numbers, with a warning.
  Patterns are only ever built from escaped literals and the bounded date directives (literal words
  tolerate optional spaces between characters, for words the grid splits), and matched text is capped at
  2,000 characters, so no layout can make matching run away. The two RBC layouts are seeded as such
  metadata under their old keys; the earlier code's tests run unchanged against them.

  `pdf-analyzer.ts` infers a layout from samples: the transaction date format is the one most lines start
  with; date columns are clusters of where dates start; transaction rows are rows with an amount after the
  first row that starts with a date; amount columns are amounts whose horizontal extents overlap (so left-
  and right-aligned columns both work), dropping a later "column" whose values sit next to their own label
  (a summary panel sharing the rows). Header words assign debit, credit and balance roles (else position,
  and co-occurrence for a running balance). Stops are placed where every start in a column lies left of
  them and every start in the next lies right; after a right-aligned column, just past its right edge. A
  parity with too few transactions gets the other's stops shifted by the difference in where dates start.
  Descriptions continue below the amount when most description-only lines between a transaction's amount and the next date have words (reference numbers don't count). The description column's start is measured on every line of the transaction region, since statements that print each date and description as one run only show it on the lines below. The row band is chosen by running the engine with a few heights; totals are proposed only when their
  value equals the sum of the transactions found, and are kept only if they reconcile in every sample.
  A row with amounts in both the debit and credit columns is tried as a `totals` rule first: read as a
  transaction it would double the sums, so it is judged by the engine with the rule in place.

**Accounts.** The account the user chose applies to every row. Otherwise card statements use the
account whose `statement_file_pattern` occurs in the file name (longest wins), and bank statements route
each row by its account number.

The parsers are a port of the original `statement_parser.py`. `python-compat.ts` and `csv.ts`
reproduce the Python behaviour they relied on (`float()`, `string.capwords`, the `csv`
module's quoting), and an optional test compares both parsers on real statements
(`LEGACY_STATEMENT_PARSER` + `STATEMENT_SAMPLES` + `PARITY_DB`). Deliberate differences: dates may have
surrounding spaces; a UTF-8 BOM is ignored; PDF pages are separated by a line break (the original joined
the last line of one page to the first of the next); a Visa statement period without a start year can
span a year end; and the period line itself is never read as a transaction.

Duplicate detection: an expense is a duplicate if a row with the same account, date, amount (to the
cent) and description exists, counting multiplicity. Deposits match on account, date and amount. An
"already has rows in this date range" warning is also given per account. Both are computed with one query
per record type for the whole statement (the distinct keys are passed as a JSON array), not per record.

**Bounds.** One request can only do a bounded amount of work, because the server is a single thread:

* A parse producing more than `IMPORT_MAX_RECORDS` records (default 10,000; years of one account) is
  refused with 413 `TOO_MANY_RECORDS`, and parsing stops as soon as the cap is passed. A commit with more
  records than that is refused the same way before any record is validated.
* Date formats: every field (day, month number, hour…) may appear once, as directives could in Python.
  Together with the anchored pattern and bounded-width fields, this keeps the number of ways a cell can be
  split small and constant, so no format can backtrack exponentially (the pentest's `%Y` + 29 × `%H` + `Z`,
  in Excel terms `yyyy` + 29 × `h""` + `"Z"`, took 15 s on a 62-character cell). Date cells longer than 40 characters are rejected before any matching. A stored format that no
  longer compiles (saved before this rule) is skipped with a warning, never run.
* Parsed descriptions longer than `TEXT_LIMITS.description` (500) are cut to it, with one warning per
  file, so a commit of the parse result always validates; a commit carrying a longer description or
  category (only possible from a hand-built request) is refused with 400, and nothing is inserted.
* Parse, commit, rule runs (including dry runs) and statement-format writes share a per-user `heavy` rate
  limit (`HEAVY_RATE_LIMIT_PER_MINUTE`, default 30) on top of the general per-user limit.

### 2.7 Migrations

* `001_baseline.sql` — the complete bookkeeping schema (tables, indexes, 22 views), every statement
  `IF NOT EXISTS`. It seeds the two report-period rows only when they're empty. On an existing database
  it changes nothing.
* `002_users_and_audit.sql` — `app_user`, `user_session`, `audit_log`, and
  `account.statement_file_pattern`.
* `003_statement_formats.sql` — `statement_format`, seeded with the formats previously hard-coded in
  the Python parser.
* `004_user_id_autoincrement.sql` — rebuilds `app_user` with `AUTOINCREMENT` ids (never reused).
* `005_revocation_ms.sql` — adds `app_user.revoked_at_ms` and `user_session.created_ms` (converted from
  the existing second/ISO values) and drops sessions that are orphaned or not after their revocation.
* `006_uncategorized_expense_index.sql` — partial index `expense_uncategorized_IDX` on
  `expense(account_idx) WHERE category IS NULL`, so rule runs and match counts only visit uncategorized rows.
* `007_session_access_key.sql` — `user_session.access_key` (unique; what access tokens carry instead of the
  session id; null for existing sessions until their next refresh) and `user_session_superseded` (hashes of
  rotated-away refresh secrets, backfilled from `prev_token_hash`, deleted with their session by a trigger).
* `008_pdf_layouts.sql` — `pdf_layout`, seeded with the two RBC layouts.
* `009_optional_file_name_pattern.sql` — the file-name pattern uniqueness skips formats without one.
* `010_excel_date_formats.ts` (code) — rewrites every stored date format (`statement_format.settings.dateFormats`,
  `pdf_layout.spec.period.dateFormat` and `.transactions.dateFormat`) from Python strptime codes to Excel's.
  A format is converted only when the Excel form compiles to exactly the same pattern (so every statement
  reads the same dates); any other (never valid, or not expressible in Excel, such as minutes with no hour)
  is left as it was, so the editors show it as invalid and imports skip it with a warning. Other JSON keys
  and `pdf_layout.updated_at` are kept, unreadable JSON is skipped, and formats without `%` count as converted,
  so a re-run changes nothing. Each conversion, and each format left alone, is written to the audit log
  (`migration.date_formats`), and formats left alone are also printed as a warning at start-up.
* `011_profit_and_loss.sql` — `fiscal_year`, a single row holding the month and day the business fiscal year
  ends (a null day is the month's last; December to begin with), and `pnl_category_section`, the section chosen
  for a corporate expense category.
* `012_cost_of_services.sql` — rebuilds `pnl_category_section`, keeping its rows, to allow the section
  `costOfServices`.

New migrations are new files; applied files are never edited. Rolling back a deployment doesn't undo
migrations, so migrations must stay additive: older code must keep working on the newer schema. The one
exception is 010: code from before it would read the converted formats as literal text and find no dates.
To roll back past it, restore the backup the server takes before applying migrations (`BACKUP_DIR`).
After rolling back past 012, move any category out of *Cost of services rendered* first, or restore that
backup: earlier code doesn't know the section and would leave its expenses off the profit and loss report.

### 2.8 Profit and loss

`GET /api/reports/profit-and-loss` (SPEC G5) returns the finished statement, not raw totals. It takes either
`period=` (one of `PNL_PERIODS`; the current fiscal year when nothing is given) or `startDate=` and `endDate=`
(ISO 8601 dates, both inclusive), and refuses a mix of the two with a 400. `services/profit-and-loss.ts`
resolves a period from the server's date and the fiscal year end, or takes the dates as they are (`period` is
then `null` in the response). It sums deposits by description and expenses by category, puts each category in
its section, and lays the result out as a flat list of rows (`section`, `line`, `subtotal`, `total`), each with
its label and amount. The Cloudscape table and the PDF both render that list, so they can't disagree, and the
layout is tested in one place. Lines are rounded to the cent first and totals are summed in cents from the rounded lines, so the
statement always adds up as printed.

The page's date range picker holds the periods as relative ranges with our own content for that tab, since
Cloudscape's list always adds a custom *last N days*. The picker only identifies a period by its key; the dates
come from the server. `shared/pnl-range.ts` checks entered dates and reads the range from the URL (`period`, or
`from` and `to`), falling back to the default when it isn't valid. It is in `shared/` so that the backend's
test suite can cover it.

With `format=pdf` the same rows go to `services/profit-and-loss-pdf.ts`, which draws them with `pdf-lib`.
That library is plain JavaScript with the standard fonts' metrics built in, so it also works bundled in the
standalone binary, and the PDF needs no browser. The standard fonts are limited to WinAnsi, hence the text
substitutions in G5e. As with the CSV, the handler redacts the statement before drawing it, because
the router can't redact a finished PDF. The page downloads it as a Blob, like the CSV (§3).

`PUT /api/reports/fiscal-year-end` (`{ month, day }`, editors) changes the fiscal year end. A `day` of `null`
means the month's last day, and the last day by number (30 June, 29 February) is stored as `null`, so that
quarters then end with their months too.

`GET /api/reports/pnl-sections` lists the corporate expense categories with their sections, and
`PUT` (`{ categories, section }`, editors) moves some of them; a `section` of `null` deletes the choice, which
makes them automatic again. Only listed categories are accepted. Choices are keyed by the trimmed category
name in a table that only this report reads, so personal expenses can't be affected.

## 3. Web frontend

* **`AuthProvider`** (`context/AuthContext.tsx`) loads `/api/config` (setup required? reset enabled?
  currency/locale), then tries `POST /api/auth/refresh`. It schedules the next refresh a minute before
  the access token expires, and a `BroadcastChannel` signs out the other tabs.
* **`api/client.ts`** keeps the access token in a module variable (never in storage) and attaches it to
  every call. After a 401 it does a single shared refresh and retries once. The CSV export is fetched
  with the token and saved as a Blob, since a plain link can't carry an `Authorization` header.
* **Shells**: signed out → sign-in / setup / forgot / reset pages; signed in → `AppProvider` (meta,
  notifications) plus the full layout. Admin routes only exist for administrators.
* **Role-aware UI**: `useAuth().canEdit` hides create/edit/delete buttons, bulk actions, selection
  checkboxes, inline editing (`editableColumns()`), the import page and report-period editors from
  read-only users. Rule previews and dry runs stay available.
* Pages: Dashboard, Payments, Payees, Expenses, Deposits, Rules, Import, five reports, Accounts, P&L sections,
  Profile, Users, Audit log.

## 4. Deployment

### 4.1 Images

| Image | Base | Contents |
|---|---|---|
| `parsimony-backend` | `node:24-alpine` | Production npm deps for the backend only, `tini`, `su-exec`. The entrypoint fixes `/data` ownership, then runs as uid 1001. |
| `parsimony-frontend` | `nginx:1.27-alpine` | The built SPA (source maps removed) and Parsimony's nginx config. |

`/docker-entrypoint.d/40-configure-parsimony.sh` writes the server blocks at container start. That's
how HTTPS, the redirect and `SERVER_NAME` follow `.env` and the mounted certificates without a rebuild.

### 4.2 Compose

* `backend`: no published ports; `env_file: .env`; `/data` on `${DATA_VOLUME_PATH:-parsimony-data}`;
  health check `GET /api/health`; `cap_drop: ALL` with only what the entrypoint needs; log rotation.
* `frontend`: waits for a healthy backend; publishes `${BIND_ADDRESS}:${HTTP_PORT}:80` and `:443`;
  mounts `./certs` read-only; health check `GET /health`.
* Project name is always `parsimony`, so the named data volume stays the same across releases.

### 4.3 Deploy CLI

```
deployment/src/
  cli.ts        argument parsing, command dispatch
  commands.ts   deploy / rollback / status / logs / update-certs / users
  host.ts       one-shot host probe → Docker vs Finch, sudo, compose flavour, platform
  release.ts    .env parsing & validation, certificate checks, compose rendering, release state
  ssh.ts        system ssh with ControlMaster multiplexing, BatchMode
  local.ts      the Shell interface, and LocalShell for --target local
```

On the host:

```
~/parsimony/                       (--dir)
  state.json                       { current, releases (newest first, max 5), history }
  logs/deploy.log                  transcript of every deploy
  releases/<version>/
    docker-compose.yml             build: sections stripped
    .env                           mode 0600, IMAGE_TAG=<version>
    certs/                         mode 0700
```

`deploy`: validate `.env` and certificates locally → connect → probe and prepare the host → build
images (local: `build --platform <host arch>`, then `save | gzip | ssh … load`; remote: upload the
source as a tar and build there) → upload the release directory → `compose -p parsimony up -d` → poll
until `parsimony-frontend` answers `/health` **and** reaches `backend:3001/api/health`, failing fast
if a container exits. On success: record the release, prune old releases and their images, and print
the URL (and the setup code on a first install). On failure: print container logs, record the failure,
and restart the previous release (or `down` on a first install).

Version tags are `YYYYMMDD-HHMMSS[-gitsha]` in UTC.

### 4.4 Standalone binary and desktop app

`scripts/build-binary.mjs` bundles `backend-api/src/bin.ts` with esbuild into one ES module, and turns
it into a Node.js single executable application. The built web app and the SQL migrations are embedded
as assets. `scripts/build-installer.mjs` packages that executable from the files in `packaging/`:

| Platform | Installer | What the user starts |
|---|---|---|
| Linux | Flatpak bundle | `parsimony app`: starts the server (unless it already runs), opens the default browser |
| macOS | DMG with `Parsimony.app` | `Contents/MacOS/parsimony-desktop`, the bundle's executable; the server is `Contents/MacOS/parsimony` |
| Windows | MSI | `parsimony-desktop.exe` (Start-menu shortcut); the server is `parsimony.exe`, next to it and on the PATH |

The server binary keeps its name on every platform, so `parsimony app users list` works the same way
everywhere.

**The desktop launcher** (`packaging/desktop/parsimony-desktop.c`) is one C file with a `__APPLE__` half
and a `_WIN32` half. The macOS half calls Cocoa and WebKit through the Objective-C runtime
(`objc_msgSend` cast to each method's type, a delegate class built with `objc_allocateClassPair`, and
clang blocks for completion handlers), so it needs no Objective-C compiler mode. The Windows half uses
Win32 and the C COM interfaces of WebView2. Its event handlers are static COM objects with a fixed
reference count. The installer build compiles it:

* macOS: `clang -framework Cocoa -framework WebKit`, for the runner's architecture, with a minimum of macOS 13.5. The server and then the whole bundle get ad-hoc signatures.
* Windows: MSVC with a static CRT (`/MT`) and the WebView2 SDK's static loader, so the executable depends on no DLLs beyond the system's. The SDK is the `Microsoft.Web.WebView2` NuGet package, at a pinned version checked against a pinned SHA-256 and cached in `build/webview2/`. `cl` comes from the current Developer prompt, or else from the Visual Studio installation that `vswhere` finds (via `vcvarsall.bat`). The `.ico` the MSI uses is compiled in as resource 1, the window's icon.

The launcher and the server talk over the server's standard streams:

```
parsimony-desktop                                  parsimony app --desktop   (cwd: the app's folder)
  spawn, stdin+stdout+stderr piped  ───────────▶   load .env, config; GET /api/health on the configured address
                                                     ├─ answers: print "PARSIMONY_RUNNING <url>", exit
                                                     └─ else: start the server, then print
  read lines (and forward them to its own stdout)◀──   "PARSIMONY_READY <url>[/?setup=<code>]"
  load <url> in the web view                         keep serving; watch stdin
  ⌘Q / close window: close stdin  ─────────────▶   stdin 'end' → shutdown(): server.close(), closeAllConnections(),
  wait ≤ 5 s, then SIGTERM/SIGKILL                   db.close() on 'close', exit 0
  (TerminateProcess on Windows)
```

* **Why stdin, not a signal.** Windows has no SIGTERM: `TerminateProcess` gives the server no chance to close the database. A closed pipe works the same way on both platforms. It also covers a launcher that crashes or is killed, because the system closes the pipe then too, so the server never outlives its window.
* **Stdout carries a marker line** because the server's log goes to the same pipe. The launcher keeps the last 4 KB of output. If the pipe closes before `PARSIMONY_READY`, or at any time after it (except after `PARSIMONY_RUNNING`, whose process exits by design), it shows the end of that output in an alert and quits.
* **Which urls stay in the window**: those on the server's origin (scheme, host and port of the reported url), plus `about:`, `data:` and `blob:` urls. Other `http(s):` and `mailto:` urls go to the default browser (`NSWorkspace openURL:`, `ShellExecuteW`). Requests for a new window load in the same window, or go to the browser.
* **macOS web view delegates.** WKWebView does nothing for file inputs, `<a download>` or `target="_blank"` unless the host app handles them. The delegate shows an `NSOpenPanel` for `runOpenPanelWithParameters`. Downloads become `WKDownload`s, saved where an `NSSavePanel` says; an existing file there is removed first, because the panel has already asked about replacing it. A new-window request is treated as described above. If the web content process crashes, the page is reloaded. `NSAllowsLocalNetworking` lets the web view load the plain-HTTP local server under App Transport Security. `LSUIElement` is not set, so the app has a Dock icon and a menu bar.
* **Windows specifics.** The server starts with `CREATE_NO_WINDOW`, and only its own pipe ends are inheritable. WebView2's user data folder is `%LOCALAPPDATA%\Parsimony\WebView2`, because the default, next to the executable, is under Program Files. A second launch finds the first window by its class name and brings it forward. The status bar (the link-preview bubble) and DevTools are off.

`scripts/smoke-binary.mjs` checks the server's half of this protocol on every platform in CI. It runs
`app --desktop` with an empty home folder, expects `PARSIMONY_READY http://127.0.0.1:<port>/?setup=…`,
closes stdin, and expects exit code 0 with the port no longer answering.
