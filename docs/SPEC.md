# Parsimony — Specification

Parsimony is a self-hosted web app for household and small-business bookkeeping. It covers bank and
credit-card accounts, bill payees and payments, statement imports, expense and deposit categorization,
rule-based auto-categorization, and reports. It keeps its data in a single SQLite file, runs on
one machine with `npm start`, and can be deployed to any SSH-reachable Linux or macOS host as Docker
(or Finch) containers behind HTTPS with multi-user authentication.

This document covers *what* the system does. [`DESIGN.md`](DESIGN.md) covers *how*.

## 1. Goals and non-goals

Goals

* G1 — One tool for the bookkeeping workflow: import statements, categorize, track bills, report.
* G2 — Data stays with whoever runs it: one SQLite file, no external services needed (email is optional).
* G3 — Safe to expose on a network: authenticated, role-based, HTTPS, rate-limited and audited.
* G4 — Easy to run: `npm install && npm start` locally, or one `deploy` command to a remote host.
* G5 — Nothing machine- or person-specific in the repository. Paths, account numbers, credentials,
  hosts, currency and locale all come from configuration or the database.

Non-goals (v1)

* Separate, isolated ledgers per user (multi-tenancy). All users of one installation share one
  dataset, as a household or a small team does. Roles control what each user may do.
* Bank connections or automatic statement downloads.
* Offline or mobile apps. The web UI is responsive enough for a tablet.

## 2. Repository layout

The repository has three modules, plus types shared by two of them:

| Module | Contents |
|---|---|
| `backend-api/` | Node.js + TypeScript API server, SQLite access and migrations, auth, statement-parser bridge, CLI for user administration, tests. |
| `web-frontend/` | React + Vite + TypeScript single-page app built with the Cloudscape design system. |
| `deployment/` | Dockerfiles, nginx config, Docker Compose file, environment template, and a TypeScript CLI that deploys to, rolls back and inspects remote hosts over SSH. |
| `shared/` | API request/response types used by both `backend-api` and `web-frontend`. |
| `docs/` | This spec and the design. |

The root `package.json` is an npm workspace covering `backend-api` and `web-frontend`. `deployment`
is a separate package because only operators need it.

## 3. Users and environments

* E1 — **Local, single machine.** `npm start` builds the UI and serves UI and API from one process on
  `127.0.0.1:3001`. Auth still applies, so the same data can later be exposed remotely without changes.
* E2 — **Remote host.** Containers run on a Linux server (Docker) or a Mac (Finch). Only nginx is
  published on the host network (HTTP, and HTTPS when certificates are present). The API and the
  database file are reachable only through nginx.
* E3 — **Development.** `npm run dev` runs the API with reload and Vite with hot module replacement.
  Vite proxies `/api` to the API server.

## 4. Domain model

| Concept | Table / view | Notes |
|---|---|---|
| Account | `account`, `account_num` | Bank, credit-card or cash accounts. Flags: `is_credit_card`, `is_corporate` (business account), `is_active`. An account can have several account numbers (card reissues). Statement imports match on them through `vw_account`. `statement_file_pattern` (optional) is matched against uploaded file names to choose the account for formats that don't contain account numbers. |
| Payee | `payee` | A bill recipient. `payment_period` is the number of months between payments (1, 2, 3, 12…). `payee_category` is free text. |
| Payment | `payment` | A bill payment from a payer account to a payee. Next due date = last payment + `payment_period` months (`vw_last_payment`). "Due soon" = within 15 days, or 30 days for periods of 6 months or more (`vw_upcoming_payments`). |
| Expense | `expense` | A debit from a statement. `category` NULL = uncategorized. `exemption`: **≤ 1 is a fraction of the amount; > 1 is a fixed amount** (see `vw_expense`). `comment` records which automatic rule categorized it. |
| Deposit | `deposit` | A credit from a statement. `income_amount` is the part that counts as income (0 for transfers). `reviewed` = 1 once classified. |
| Statement format | `statement_format` | How an uploaded file is read, chosen by its file name and type (§5.8). CSV formats hold their column settings; PDF formats name a PDF layout. |
| PDF layout | `pdf_layout` | The parsing metadata for one family of PDF statements (§5.9), stored as JSON: page grid, statement period, statement fields, transaction columns. Identified by a stable text key that PDF statement formats reference. |
| Categorization rule | `expense_categorization_rule` | `description_filter` is a SQL LIKE pattern, wrapped in `%…%` unless it already contains `%`/`_`. Optional inclusive `minimum_amount`/`maximum_amount`. Sets `category` + `exemption`, scoped to personal or business accounts. Rules apply in ascending index order, and the first match wins. |
| Huqúqu'lláh period | `huquq_date_range` | Single row. Drives `vw_huquq_*` and `vw_expense_summary_for_date_range` (19% of income less exemptions). |
| Business (corporate) period | `corporate_date_range` | Single row. Drives `vw_corporate_transactions_for_date_range` (accountant export). |
| Fiscal year end | `fiscal_year` | Single row: `end_month` (1–12) and `end_day` (NULL = the last day of the month). December, last day, until changed. Drives the fiscal periods of the profit and loss report (G5). |
| P&L section | `pnl_category_section` | The profit and loss section chosen for a corporate expense category, one row per category. Categories without a row are placed by name (G5d). |
| User | `app_user` | Email (unique, case-insensitive), display name, password hash, role, revocation instant (`revoked_at_ms`, plus legacy `tokens_invalid_before` in seconds), timestamps. User ids are never reused after a deletion. |
| Session | `user_session` | One row per signed-in browser: hashed refresh token (plus a bounded history of rotated-away hashes, for reuse detection), the random key its access tokens carry, creation instant (ms), expiry, last use, IP and user agent. |
| Audit entry | `audit_log` | Who did what and when: auth events, user administration and every data-changing API call. |
| Schema version | `schema_migrations` | Migrations that have been applied. |

## 5. Functional requirements — bookkeeping

### 5.1 Dashboard
* D1 — Counts of uncategorized expenses and unreviewed deposits (personal and business), each linking to a pre-filtered list.
* D2 — Bills due soon, with a one-click "Record payment" pre-filled from the last payment.
* D2a — *Huqúqu'lláh payment estimate*, directly below the bills and above the spending chart: the payment estimate from the Huqúqu'lláh report (G1), with the same figures and links, plus the report's period among its details, shown read-only as its first and last day (the stored end date is exclusive). Its header links to the Huqúqu'lláh report in one click, where the period can be edited and the full details seen.
* D3 — *Spending by month* chart (titled *by quarter* or *by year* to match the grouping): a stacked vertical bar chart of categorized spending, one bar per period, stacked by category, for the *Personal* or *Corporate* scope (segmented control, default *Personal*). Spending leaves out uncategorized expenses and the non-spending categories *Transfer*, *3rd Party* and *Huquq*. Every period in the range gets a bar, including periods with no spending.
* D3a — Time horizon: a date range picker, defaulting to *Last 12 months*. Relative options are the last 3, 6, 12 and 24 months, plus a custom number of months or years. A relative range of *N* months runs from the first day of the month *N − 1* months before the month of the scope's latest expense through that expense's date (or today if there are no expenses), so the chart stays useful when statements lag behind. An absolute range is any start and end date, inclusive.
* D3b — Grouping: a *Monthly / Quarterly / Yearly* segmented control (default *Monthly*). Periods are calendar months (`2026-03`), quarters (`2026 Q1`) and years (`2026`). A range that starts or ends partway through a period shows only the part of that period inside the range. A range is refused if it would yield more than 240 periods.
* D3c — Category filter: a multiselect listing every category with spending in the chosen scope and range, largest first, with *Select all*. All are selected by default, and categories that appear when the range changes are selected too. Deselected categories are left out of the chart entirely.
* D3d — Legend: at most eight entries. When eight or fewer categories are selected, each gets its own series and a palette colour. When more are selected, the seven with the largest total over the range get their own series and the rest are summed into an implicit *Other* series, always last and always gray, whose popover lists the categories it groups. As on the Huqúqu'lláh charts (G1a), the implicit *Other* appears only when it groups at least two categories.
* D3e — A category explicitly named *Other* is an ordinary category: it is listed in the filter, ranks by its total like any other, and gets a palette colour (never gray) whenever it has its own series, which tells it apart from the implicit *Other*. When it doesn't make the cut, it is grouped into the implicit *Other* like any other category.
* D3f — *Income by month* chart, directly below the spending chart and separate from it: the same stacked bar chart, scope control, time horizon (D3a), grouping (D3b), filter (D3c) and legend rules (D3d) as the spending chart, with its own settings. Its groups are *income sources* rather than categories:
  * Reviewed deposits count their income amount, grouped by description (trimmed; an empty description is shown as *No description*). Deposits with no income (transfers) are left out.
  * Unreviewed deposits count their full amount, since any of it could be income (as in the Huqúqu'lláh maximum payment), and form a single source named *Unreviewed*. It ranks, filters and is grouped into the implicit *Other* like any other source.

  A relative range anchors on the scope's latest deposit rather than its latest expense.
* D4 — Statement coverage: active accounts whose last transaction month is before last month, or that have missing months.

### 5.2 Accounts
* A1 — List accounts with flags, number of account numbers, first/last transaction month and missing-month count. Filter by active / personal / business / credit card.
* A2 — Create and edit an account: name, credit card, business, active, its account numbers and an optional statement file-name pattern.
* A3 — Account numbers are masked (last 4 digits) by default and can be revealed by editors and administrators. Read-only users only ever receive masked numbers from the API — account and payee account numbers, and any run of 7 or more digits (spaces or dashes allowed) in other text such as account names, descriptions and confirmations, are shown as `••••` + the last 4 digits in every response and export. Their searches, filters, sorts and rule previews match only that masked text.
* A4 — Delete only when the account has no expenses, deposits or payments. Otherwise the user is told to deactivate it.

### 5.3 Payees
* P1 — List payees with category, period, active flag, last payment date/amount and next due date.
* P2 — Create / edit / deactivate. Category is free text with suggestions from existing values.
* P3 — Delete only when the payee has no payments.

### 5.4 Payments
* M1 — "Upcoming" view: each active payee's last payment and next due date, with status *Overdue / Due soon / Scheduled*.
* M2 — "History" view: paginated, filterable by payee, payer account, date range and text (confirmation #), sortable by date/amount.
* M3 — Record a payment: payee (active only), date (default today), amount, confirmation #, payer account. Amount and payer account are pre-filled from the payee's last payment.
* M4 — Edit and delete payments.

### 5.5 Transactions
* T1 — Expenses list with server-side pagination. Filters: scope (personal/business/all), accounts, categories (incl. *Uncategorized*), date range, description text. The account and category filters are multiselects with text filtering and *Select all*, in the style of the dashboard charts' filter (D3c): all options are selected by default and the trigger reads *All N …* or *K of N …*; deselecting everything shows no rows. Changing scope resets the category selection. Sort by date/amount/description.
* T2 — Inline edit of category (suggestions from existing categories for the scope) and exemption; edit of comment.
* T3 — Bulk edit: select rows → set category and/or exemption.
* T4 — "Create rule from transaction": opens the rule editor pre-filled with a filter derived from the description.
* T5 — Deposits list with the same filters, plus a *Reviewed*/*Unreviewed* status multiselect in place of the category filter. Also sortable by income amount and by status, ordered *Unreviewed*, *Transfer*, *Partly income*, *Income* (ascending). Edit income amount, reviewed flag, description and comment. Bulk actions: *Mark as income* (income = amount, reviewed) and *Mark as transfer* (income = 0, reviewed, comment "Transfer"). For editors, each row's status cell also has a one-click button that toggles that deposit's reviewed flag, leaving its income amount unchanged; it duplicates *Mark as unreviewed* and the reviewed flag edit for convenience, and the *Actions* menu keeps every action.
* T6 — Manual entry of an expense or deposit (cash, corrections), and delete.
* T7 — Exemptions shown in human form (e.g. "100%", "90%", "$20.00") along with the exempt amount.

### 5.6 Categorization rules
* R1 — List rules for the selected scope, with the number of uncategorized expenses each would match.
* R2 — Create / edit / delete rules. The editor shows a live preview of matching uncategorized expenses.
* R3 — Run rules: a dry run shows, per rule, how many rows it would categorize (first match wins) and lets the user drill into them. *Apply* performs the update in one transaction and writes an `Automatic Rule (…)` comment on each row. Read-only users may dry-run ("Preview rules") but not apply. A scope holds at most `RULES_MAX_PER_SCOPE` rules (default 2,000).
* R4 — Rule semantics: LIKE wrapping, inclusive min/max, scope by `account.is_corporate`, ordering by index, `category IS NULL`. A cleared category is always stored as NULL, never `''`.

### 5.7 Statement import
* I1 — Upload one or more CSV/PDF statements. The file name selects the **statement format** (e.g. "RBC Personal Visa … .pdf"): the active format of the same file type whose pattern occurs in the name (case-insensitive; the longest pattern wins). For a file no format matches, the preview offers the active formats of its file type to choose from (and links to the Statement formats page); the file is then parsed again with the chosen format (`formatIdx` on `POST /api/import/parse`, which must name an active format of the file's type).
* I2 — Statements are parsed by the API server itself (TypeScript; PDFs with pdfjs). No external interpreter is needed. The target account comes from one of these, in order:
  1. the account the user picked in the UI,
  2. account numbers contained in the statement itself, matched against `account_num` (bank statements),
  3. the account whose `statement_file_pattern` occurs in the file name (case-insensitive; the longest match wins; card statements).
  If none of these yields an account, the file produces a warning asking the user to pick one.
* I3 — Preview every parsed record with account, date, description, amount and type. Records that already exist (same account, date, amount and description, counting multiplicity) are flagged as duplicates and unselected by default. Parser warnings (e.g. totals that don't reconcile) are shown prominently.
* I4 — Commit selected records in one transaction, optionally running categorization rules afterwards.
* I5 — One statement parse may yield, and one commit may insert, at most `IMPORT_MAX_RECORDS` records (default 10,000); larger files or batches are refused (413 `TOO_MANY_RECORDS`) and must be split.

### 5.8 Statement formats
* F1 — List formats with name, file-name pattern, file type, statement kind, column mapping, date formats and status; filter by text and file type. Editors and administrators manage them; the page is hidden from read-only users, like Import.
* F2 — Create, edit, duplicate, deactivate and delete formats. The file-name pattern is optional (at least 2 characters when given); a format without one is never picked from a file name, only chosen on the import page (I1). A pattern can be used once per file type; any number of formats can go without one (migration 009).
* F3 — **CSV formats** are entirely data: statement kind (*credit card*: one account per file, credits are refunds, card payments skipped; *bank account*: an account number on each row, money in is a deposit), rows to skip, and either fixed column positions with a column count or column titles read from a header row, plus date formats tried in order (Microsoft Excel custom date codes such as `yyyy-mm-dd` or `mmm d, yyyy`, each field at most once per format; date cells longer than 40 characters never match). Every date-format field has an info button whose popover explains the codes with examples, and shows the dates a valid format reads as you type. A sample file can be previewed in the editor with numbered columns; it never leaves the browser.
* F4 — **PDF formats** pick a PDF layout (§5.9) and hold no settings of their own. The layout picker in the create/edit dialog has a *Create PDF layout* call to action; it goes to the layout editor page (manual or from sample PDFs), and on saving (or cancelling) returns to the dialog with everything already entered, and the new layout selected. Several formats may share one layout.
* F5 — The built-in formats are seeded by a migration and can be edited like any other.

### 5.9 PDF layouts
A PDF layout is **metadata, not code**: everything needed to read one family of PDF statements is stored in the database and interpreted by one generic PDF engine. Nothing in the engine is specific to a bank.

* L1 — *Administration → PDF Layouts* (after *Accounts* and *Statement formats*) lists layouts with name, statement kind, description and the statement formats that use them; filter by text. Like Statement formats, the page is for editors and administrators and hidden from read-only users.
* L2 — Create, edit, duplicate and delete layouts. The editor is a page of its own, not a dialog: `/pdf-layouts/new` (from sample PDFs or manually; `?duplicate=<key>` for a copy) and `/pdf-layouts/<key>`, under *PDF layouts* in the breadcrumbs. A layout name is unique (ignoring case). A layout used by a statement format can't be deleted; the refusal names the formats. Editing a layout changes how every format that uses it reads statements from then on.
* L3 — A layout's metadata (validated on the server, all of it editable in the UI):
  1. **Statement kind** — *bank account* (rows carry the statement's account number, money in is a deposit) or *credit card* (one account per file, credits are refunds, card payments are skipped), read by the same row parsers as CSV formats (F3).
  2. **Page grid** — column boundaries (x positions in points, ascending) for odd and for even pages, since statements often alternate margins; the row band height that lines are snapped into; and the characters removed from the text before reading it (by default `,` and `$`).
  3. **Statement period** (optional) — the text before the period (optional), the word between its two dates (e.g. *to*), and the date format, with the year (e.g. `%B %d %Y`). The start date may leave out its year; it is then taken from the end date (or the year before, for a period spanning a year end). Gaps between words, and words split across columns, are tolerated. Statements that print only the end of their period (e.g. *Statement date: January 14, 2026*) have no word between the dates; the text before the date is then required, since it is what tells the end date from the statement's other dates. The first line with that text and a date gives the period. A layout that looks for two dates warns when it finds no period but only one date follows its text, and says to choose *Only the end date*. The line holding the period is never read as a transaction.
  4. **Statement fields** — rules that read a value next to a label: the account number (bank statements), and the statement's total debits and total credits. Each rule has the label texts to look for, how they're compared (*starts with*, *ends with*, *equals*, *contains*; optionally case-sensitive), where the label is (the cell just before the value, or all the cells before it), whether the value's sign is ignored, and whether a match sets the field (first match wins) or adds to it once it is set (e.g. interest and fees on top of purchases). Statements that list both totals on one line (e.g. *Nov 18 · Closing totals · 1,565.00 · 4,227.23*) use a *Total debits and credits (one line)* rule instead (L3a).
  5. **Transactions** — the date column and its date format (with or without the year), the description column, and the amounts: either separate debit and credit columns or one signed column (stating whether positive amounts are debits or credits). Two row styles: *every transaction has its own date* (its description may continue on the lines below, up to the amount; lines after the amount are ignored), or *a date starts a day's transactions* (later transactions without a date share it; description lines are held until the line with the amount; a new date, or a line with other content but no amount, clears them). With *every transaction has its own date*, a layout can also say that the *description continues below the amount* (amount on the first line, details on the lines below): those lines are joined to the transaction up to the next date, a line with something in the date column or a number elsewhere (a total, “CONTINUED…”), or the end of the page; text off to the side (a side panel) doesn't end it. Optionally, leading date cells that ran into the description are split back out using the date format.
* L3a — **Both totals on one line.** A *Total debits and credits (one line)* rule reads the total debits and the total credits from the layout's debit and credit columns of the line with its label, so the layout needs separate debit and credit columns (the editor and the server refuse the rule otherwise). Its label is what comes before the first of the two amounts: the cell just before it, or all the cells before it. The other rule settings work as for single totals, and amounts are read in the layout's amount format.
  * A line with the label is **never a transaction**, even when it is dated like one, is repeated (the first gives the totals), or has no readable amounts. It ends the transaction being read; with *a date starts a day's transactions*, the day goes on after it.
  * A total left blank next to the other one is zero. One that can't be read is not: it is reported as not found.
  * Both totals are then reconciled like any others (L5), per account section when there are any. So a label that also matches a real transaction, which leaves that transaction out, shows up as a mismatch.
  * Rules for a single total don't leave the lines they match out of the transactions.
* L4 — Transaction dates without a year need the statement period: the year is the period's end year, or its start year, whichever puts the date inside the period; dates that fit neither are not transaction dates. When only the end date is printed, a transaction date takes the year that puts it in the 11 months (334 days) up to the end date; the month after the end date is left out, so a payment due date isn't read as a transaction of the year before. A layout whose transaction date format has no year must define a period. A bank layout with an account-number rule starts reading transactions only once the account number has been found.
* L4a — **Account sections** (bank layouts, optional). Statements that hold several accounts (chequing, savings, a child's account…), each in a section headed by its account number on a line of its own, set an *account number format*: `#` a digit, `?` a letter or digit, other characters as written (spaces optional), and `*` at the start or end for other text in the cell that isn't part of the number; at least 4 placeholders. Any cell matching the format as a whole starts that account's section: the rows below it, up to the next heading, carry its number (as printed) and import to the account with that number (spaces ignored); a heading repeating the current number (e.g. at the top of each page) continues the section. A new section ends any transaction being read and resets the statement totals; each section's totals are checked against its own transactions, a section that lists none is not a warning (a warning only if no section lists one). Transactions are read only once the first heading is found; a layout whose format matches nothing warns so. An account-number rule then only applies before the first section. The editor's results list each account with its transactions and totals, and the preview highlights the headings.
* L4b — Text the layout looks for in the statement (the period's date format, the text before its dates and the word between them, the transaction date format, field labels and the account number format) can't contain a character of *Characters to remove*, which is taken out of the statement first, so it could never match (date directives such as `%Y` and the account format's placeholders don't count). The editor warns next to each such value and under *Characters to remove* as you type; saving is still allowed, and reading a statement with such a layout (testing or importing) gives a warning naming the value and the characters.
* L5 — When a layout reads a total, the transactions found must add up to it (per account section, with account sections); a mismatch, or a total rule that matched nothing, is a warning on import. A statement with no transactions is a warning.
* L6 — **From sample PDFs.** Uploading one or more sample statements (up to 5 files) infers a complete layout: the transaction date format and columns, the page grids for odd and even pages, the row band, the amount style (and which column is debits, credits or a balance), the row style (and whether descriptions continue below the amount: when most lines below a transaction's amount are words rather than reference numbers), the statement kind, the statement period (or, when transaction dates have no year and there is no date range, the end date after a label such as *Statement date* or *Period ending*), the account-number rule, or account sections when a sample has account numbers of one shape on lines of their own with at least two different numbers and the sections keep every transaction (L4a), and the total rules (a total is only proposed when its value matches the sum of the transactions found, or of one account section's, in every sample that has it; a line with both totals in the debit and credit columns is looked for first, and proposed as one rule (L3a) when leaving it out makes both match). The result opens in the editor with a preview of the transactions each sample yields and notes on anything that couldn't be inferred, so it can be corrected before saving. Samples are analysed in memory and never stored.
* L7 — **Test a layout.** The editor runs the current, unsaved metadata against the sample PDFs (upload them in the editor; those analysed are kept) and shows, for the sample chosen, its pages drawn as they print (react-pdf), one page at a time with pagination, fitted to the preview's width and zoomable (50–300%, remembered in the browser). Over the page:
  * each column between the page's boundaries (odd or even, by the page's number) is shaded at 25% opacity in the Cloudscape chart palette's colour for its number, and titled above the page with its number and what the layout reads there (*Date*, *Description*, *Debit*, *Credit*, *Amount*, or *not read*);
  * each boundary is a dashed vertical line that can be dragged left and right, kept at least a point from its neighbours and the page edges, in half points; the move is converted from screen pixels with the page's scale. While dragged, hovered or focused it shows the two columns it separates and its position. It is also a keyboard slider (arrow keys: 1 pt, with Shift 10 pt; Home and End: as far as it can go). A move updates the page grid fields; with *even pages use the same boundaries*, a move on an even page moves the shared boundary;
  * rows the statement period, account number, total debits and total credits were read from (and any repeated totals line left out of the transactions, L3a) are outlined and striped in their own colours (apart from the column colours) and labelled; a legend lists them with links to their pages.
  After any change to the layout's metadata (a drag, or any field), or to the samples, the samples are read again 500 ms after the last change, provided the metadata is valid (otherwise the preview keeps the last result and says why); answers to superseded tests are dropped. The statement period, fields, transactions and warnings the chosen sample yields are shown below the preview. On screens at least 1200px wide, the preview and the metadata fields are side by side in a resizable Cloudscape panel layout (the fields in the panel at the end), each scrolling on its own; narrower, the fields come first and the preview below them.
* L8 — The two RBC layouts (*RBC bank account statement*, *RBC Visa statement*) are seeded by a migration as metadata, under the keys the seeded PDF statement formats already reference, and parse statements exactly as the earlier built-in code did. They can be edited or deleted like any other layout.

### 5.10 Reports
* G1 — Huqúqu'lláh: edit the date range; show the payment estimate, then income by description (ending in a totals row), then the expense summary by category with *Exempt*, *Non-exempt*, *Uncategorized* and *Total* columns, where *Total* is the sum of the row's other three (ending in a totals row, each total under its column).
* G1b — Every column of the income and expense tables is sortable. Both default to their total dollar amount (*Income*, *Total*) in descending order. The totals row stays last whatever the sort.
* G1a — Between the payment estimate and the income table, four charts of equal height: four side by side when the content area is at least 1280px wide, two by two when it is at least 912px wide, and otherwise stacked vertically:
  1. *Income and expenses* — a stacked vertical bar chart with two bars: *Income*, stacked from reviewed income and unreviewed deposits, and *Expenses*, stacked from exempt and non-exempt expenses, the estimated payment and uncategorized expenses. An *Expenses* bar taller than the *Income* bar shows the period was overspent.
  2. *Income* — a donut of reviewed income by source, with its total in the centre: income by description, as in the income table (an empty description is shown as *No description*).
  3. *Exempt expenses* — a donut of exempt expenses by category, with their total in the centre.
  4. *Non-exempt expenses* — a donut of non-exempt expenses by category, with their total in the centre.

  On the bar chart, unreviewed deposits count the same amount as the payment estimate's *Unreviewed income*, and reviewed deposits with no income (transfers) are left out. Unreviewed deposits and uncategorized expenses share one legend entry, *Uncategorized*, which is always gray and always the last series, so it tops both bars. The donuts leave out unreviewed deposits and uncategorized expenses. Each chart shows an empty state when it has nothing to show. The donuts show at most seven slices: slices under 3% of the chart's total, and any past the sixth largest, are grouped into an *Other* slice whose popover lists them. *Other* is used only when it would group at least two of them.
* G2 — Business: edit the date range; table of business transactions with CSV download for the accountant.
* G3 — Payment totals by year and payee, filterable by year and by scope with a *Personal / Corporate / All* segmented control (default *All*), as on the transaction lists. Scope follows the paying account's `is_corporate` flag.
* G4 — Statement coverage per account.
* G5 — **Profit and loss.** *Reports → Profit and loss* (`/reports/profit-and-loss`): an income statement of the transactions on business accounts for one period or date range, on screen as a Cloudscape table and as a PDF download. Every role can view and export it.
* G5a — **Periods.** *Period* is a date range picker. Its relative mode offers four periods: the current and last fiscal year, and the current and last fiscal quarter. Its absolute mode takes any start and end date, both inclusive, which may be the same day; the end can't be before the start. The report opens on the current fiscal year. The choice is kept in the URL: a relative period by name, so that a bookmark moves on with the date, and an absolute range by its dates. A URL with an unknown period or invalid dates opens the default. There are no calendar-year or calendar-quarter periods; use an absolute range for those.
  * The picker shows and takes dates in ISO 8601 format (`YYYY-MM-DD`). The statement's heading, on screen and in the PDF, writes them out (G5d).
  * Fiscal years run for twelve months up to the fiscal year end, which can be any day of the year. Fiscal quarters end on that same day of the month, every three months: a year ending 5 April has quarters ending 5 July, 5 October, 5 January and 5 April. In a month too short for the day, the quarter ends on the month's last day. When the fiscal year ends on the last day of a month, so does every quarter.
  * *Current* is the period holding today (the server's date), up to and including its last day. The whole period is reported, and its heading says it is still in progress. *Last* is the period before it, so it is always complete. An absolute range is in progress when it holds today.
* G5b — **Fiscal year end.** Editors and administrators choose the month and day the fiscal year ends on the report page: a day of the month, or its *Last day* (which in February follows leap years). It is stored in the database and shared by all users. Read-only users see it but can't change it. It doesn't affect the business export's own date range (G2). Fiscal years defined by weeks (52/53 weeks) aren't supported.
* G5c — **What is counted.** The same transactions as the business export (G2), less its transfers:
  * *Revenue*: the income amount of reviewed deposits, by description, trimmed, with an empty description shown as *No description* (the same sources as the income chart, D3f). The part of a deposit that isn't income (all of it, for a transfer) is left out. Unreviewed deposits count in full, since any of it could be income, on one line of their own, *Unreviewed deposits*.
  * *Expenses*: the full amount of every expense, by category, except those categorized *Transfer*. Refunds (negative expenses) reduce their category. Expenses with no category are the line *Uncategorized*. An exemption doesn't reduce an expense, since it is a tax matter and not a cost.
  * When the period has unreviewed deposits or uncategorized expenses, the page warns that the result may change, with their amounts and links to the transactions.
* G5d — **Layout.** A multi-step income statement, following US GAAP presentation: revenue, cost of goods sold, cost of services rendered, *gross profit* (revenue less both costs), operating expenses, *operating income*, other expenses, *income before income taxes*, income tax expense, *net income*. Each section lists its income sources or expense categories, largest first (*Uncategorized* and *Unreviewed deposits* last), and ends in its total. Revenue, operating expenses, operating income and net income are always shown; the other sections and their subtotals are shown only when they have lines. Subtotals that are negative are named as losses (*Net loss*), and negative amounts are in parentheses.
  * Each expense category belongs to one section: the one chosen for it (G5f), or else one picked automatically from its name, ignoring case and punctuation. *Uncategorized* is always an operating expense. Automatically, any name not listed here is an operating expense:

    | Section | Category names |
    |---|---|
    | Cost of goods sold | Names that start with *COGS* or *Cost of goods*, *sales* or *revenue* |
    | Cost of services rendered | Names that start with *Cost of service(s)* |
    | Other expenses | *Interest*, optionally after *bank*, *credit card*, *loan* or *mortgage*, and before *expense*, *charge(s)*, *paid* or *payment(s)*; names that start with *Non-operating* |
    | Income tax expense | *Income tax(es)*, *Corporate tax(es)* or *Corporation tax(es)*, optionally after *federal*, *provincial*, *state* or *corporate*, and before *expense*, *instalment(s)* or *payment(s)* |
  * The heading names the statement and the period it covers (*For the fiscal year ended December 31, 2025*, or *For the period from February 1, 2025 to March 15, 2025* for an absolute range), and states that it is unaudited, on the cash basis (transactions count when they reach the bank, so there are no accruals or depreciation), and in which currency.
* G5e — **PDF.** *Export to PDF* downloads the statement for the period shown: US Letter, the same heading, lines and amounts as the table, single rules above totals and a double rule below net income. A long statement continues on further pages, each with the heading and page number. For read-only users it is masked like every export (A3). It uses the standard PDF fonts, which cover Western European text: other accented letters lose their accents, and characters from other scripts print as `?`.
* G5f — **P&L sections.** *Administration → P&L sections* (`/pnl-sections`) lists every category used on corporate expenses, except *Transfer*, with its number of expenses, its section (*Cost of goods sold*, *Cost of services rendered*, *Operating expenses*, *Other expenses* or *Income tax expense*) and whether that was chosen or automatic. Select one or more categories to move them to a section, or back to automatic. The list can be filtered by text and sorted by any column, by section to begin with. The report's *Edit sections* button leads here.
  * Like Statement formats, the page is for editors and administrators and hidden from read-only users, and the choices are shared by all users.
  * A choice applies to all periods of the profit and loss report, past ones included. It changes nothing else: not the expenses themselves, not personal expenses in a category of the same name, and no other report.
  * A choice is kept, and stays listed, when no expense uses its category any more.

## 6. Functional requirements — users, authentication and authorization

### 6.1 Roles

| Role | Read data | Create / edit / delete data, import, run rules, change report periods | Manage users, view audit log |
|---|---|---|---|
| `ADMINISTRATOR` | ✓ | ✓ | ✓ |
| `EDITOR` | ✓ | ✓ | — |
| `READ_ONLY` | ✓ (account numbers masked) | — | — |

* U1 — The server enforces roles on every endpoint. The UI hides or disables actions the user's role doesn't allow. That is a convenience only; the server is what enforces access.
* U2 — There is always at least one administrator. The API refuses to delete or demote the last one, including when several such changes are made at the same time.

### 6.2 First run
* U3 — If no users exist at startup and `ADMIN_EMAIL` + `ADMIN_PASSWORD` are set, that administrator is created. The variables are ignored once any user exists.
* U4 — Otherwise the server generates a one-time **setup code** and prints it to its log. The sign-in page then offers "Create the first administrator", which requires the setup code. A remote installation therefore can't be claimed by whoever reaches it first.
* U5 — A command-line tool (`npm run users -w backend-api -- …`, also available inside the container) can list users, create a user and reset a password, for recovery when no administrator can sign in.

### 6.3 Sign-in and sessions
* U6 — Users sign in with email and password. A failed sign-in gets the same error whether the email exists or not.
* U7 — A successful sign-in creates a session: a short-lived **access token** (JWT, 15 minutes by default) returned to the page and kept in memory only, plus a long-lived **refresh token** (7 days by default, rotated on every use) in an `HttpOnly`, `SameSite=Strict` cookie scoped to `/api/auth`, marked `Secure` whenever the request arrived over HTTPS.
* U8 — The page silently refreshes the access token before it expires and after a reload. If a refresh token is presented that has already been rotated away (possible theft), the whole session is revoked. Any other wrong refresh token is simply refused, without affecting the session, and gets the same answer as an unknown or expired one. Access tokens don't contain the session id or anything that could be used as (part of) a refresh token.
* U9 — Sign out revokes the current session — only when the request presents that session's full, current refresh token; otherwise it does nothing (and still answers 204). Sign-out and a failed refresh clear the refresh cookie only if the request carried one. "Sign out everywhere" revokes all of the user's sessions and invalidates their outstanding access tokens.
* U10 — Changing a password, changing a role, or an administrator resetting a password revokes all of that user's sessions.
* U10a — Concurrent changes to one user's credentials take effect in the order they were made: an administrator's "sign out all sessions", password reset or deletion always wins over a password change that was already in progress (the session that change handed out is revoked too), and a change never lands on a different account.
* U10b — A sign-in that is in progress when the account is deleted, its password reset, its role changed or its sessions revoked fails (401) and leaves no session; a sign-in never issues a session that such a change made before it completed would have revoked.
* U11 — Every authenticated request and every refresh re-checks that the user still exists and that the session was created strictly after the user's last revocation (millisecond precision, so a token minted in the same second as a revocation is rejected).

### 6.4 Password management
* U12 — Passwords are 8–128 characters and stored only as salted, memory-hard hashes (scrypt).
* U13 — Users can change their own password (current password required) and display name on a Profile page.
* U14 — Administrators can create users with an initial password, change roles and display names, reset passwords and delete users.
* U15 — **Forgot password (optional).** When SMTP **and** `PUBLIC_URL` are configured, the sign-in page offers "Forgot password?". Reset links are always built from `PUBLIC_URL`, never from the request's Host header. The API always replies with the same message whether or not the email exists. Reset links expire after 30 minutes and stop working once the password has been changed. Without SMTP the link is hidden and an administrator resets passwords instead.

### 6.5 Abuse protection and audit
* U16 — Abuse limits, none of which one caller can spend on another's behalf. Exceeding a limit returns 429 with `Retry-After`; throttled attempts are audited (at most one row per key per minute).
  * Sign-in: after 5 consecutive failures for an email (registered or not, so a lock reveals nothing) it is locked for 1 minute, doubling with each further failure up to 15 minutes; a successful sign-in clears the streak. Separately, each client IP may fail at most 100 sign-ins per minute; successful sign-ins never count. Failed sign-ins for a registered email are audited against that user.
  * Refresh: limited per session (default 30/minute), counting only requests that present one of the session's own refresh secrets; requests without the refresh cookie are rejected before any limit is counted. Sign-out is not rate-limited.
  * Setup and password-reset endpoints: per client IP (default 10 requests/minute); password change: per user.
  * Other API calls are rate-limited per user (default 600/minute). Expensive ones — statement parse and commit, rule runs and dry runs, statement-format writes — also share a smaller per-user budget (default 30/minute).
* U17 — The audit log records sign-in success and failure, sign-out, password changes and resets, user administration, and every data-changing request (user, method, path, status, IP, time). Administrators can browse it in the UI. Entries older than `AUDIT_RETENTION_DAYS` (default 365) are pruned at startup.

## 7. Non-functional requirements

### 7.1 Data
* N1 — **SQLite is the only database.** The file path is configurable. Its default is `data/parsimony.sqlite` in the repository for local runs, and `/data/parsimony.sqlite` on a persistent volume in containers.
* N2 — **Schema migrations** run automatically at startup, in order, each in a transaction, and are recorded in `schema_migrations`. The baseline migration creates the bookkeeping schema if it is missing and leaves an existing database untouched, so databases created by earlier versions or by the original Python scripts upgrade in place. Later migrations only add things (new tables, new nullable columns).
* N3 — A timestamped backup (`VACUUM INTO`) is written at every startup **before** migrations run. The newest `BACKUP_KEEP` (default 10) are kept.
* N4 — All multi-row writes are atomic. SQL is always parameterized. Inputs are validated on the server.
* N4a — Every stored free-text field has a maximum length (`TEXT_LIMITS` in `shared/types.ts`, counted after any trimming); longer values are refused with 400 `VALIDATION_ERROR` on create, update, bulk edit and import commit, and the UI inputs carry the same `maxLength`. Statement import shortens over-long parsed descriptions to the limit with a warning instead of failing the file. Shared reads leave out legacy values stored before the limits: `/api/meta` omits longer categories and payee categories and shortens account names, and rule match counts and previews skip over-long filters and descriptions (see DESIGN §2.3).

  | Field | Max |
  |---|---|
  | Expense / deposit / import description | 500 |
  | Expense / rule / payee category, import category | 100 |
  | Expense / deposit comment | 2,000 |
  | Rule description filter (also preview) | 200 |
  | Account name | 100 |
  | Account number (spaces removed); numbers per account | 64; 20 |
  | Account statement file pattern | 200 |
  | Payee name; payee account number | 200; 64 |
  | Payment confirmation | 200 |
  | List search (`q`) and category filter | 200 |
  | Statement format name, file pattern, header names (unchanged) | 200 |
  | PDF layout name; description | 200; 1,000 |
  | PDF layout label texts and period words | 200 |
* N5 — Foreign-key enforcement stays off (the schema declares `ON DELETE CASCADE`). Referential checks are explicit, so deleting a record can never silently delete transactions.
* N6 — Tests run against a freshly migrated temporary database seeded with synthetic data and never touch a real database.

### 7.2 Security
* S1 — No secrets in the repository or in images. `.env` files, certificates and data are git- and docker-ignored. Templates (`.env.example`) use obvious placeholders.
* S2 — The JWT signing secret comes from `JWT_SECRET` (at least 32 characters) if set. Otherwise a random secret is generated on first start and stored next to the database with mode `0600`.
* S3 — In containers, TLS terminates at nginx with TLS 1.2/1.3 only. When HTTPS is enabled, HTTP redirects to HTTPS (except the health check), and HSTS is sent.
* S4 — Security headers on every response: `Content-Security-Policy` (scripts from self only), `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`/`frame-ancestors 'none'`. API responses are `Cache-Control: no-store` so no proxy or browser cache keeps one user's data.
* S5 — The API and UI are served from one origin, so CORS stays disabled. API calls carry the access token in the `Authorization` header (not a cookie), which makes them immune to CSRF. The refresh cookie is `SameSite=Strict`.
* S5a — State-changing API requests (anything but GET/HEAD/OPTIONS) from another site are refused with 403 `CROSS_SITE_REQUEST`: `Sec-Fetch-Site` must be `same-origin` (or `none`), and an `Origin` header, when sent, must be this server's (`PUBLIC_URL`, or the scheme and host the browser connected to). `Origin: null` is refused. Clients that send neither header (curl, scripts) are not affected. Routes that take a JSON body accept only `application/json` (parameters and `+json` types allowed); any other or missing content type on a non-empty body is 415 `UNSUPPORTED_MEDIA_TYPE`, so an HTML form can't submit to them. This closes login CSRF: an off-site page can't sign a visitor into another account by planting its refresh cookie.
* S6 — The API container runs as a non-root user with all other Linux capabilities dropped, and is not published on the host network. In the nginx container only the master process runs as root (to read the TLS key and bind ports); workers run unprivileged.
* S7 — Statements are parsed in memory from size-limited uploads and never written to disk. PDFs are read with pdfjs, which runs no code from the document. PDF layouts are declarative: they contain no code and no user-written regular expressions (the engine builds its patterns from escaped literal text and the bounded date directives), so a layout can't make parsing run away. Layout analysis and layout tests take at most 5 files per request and share the per-user `heavy` budget.

### 7.3 Packaging and deployment
* K1 — **Containers.** A backend image (Node + the API) and a frontend image (nginx serving the built SPA and proxying `/api` to the backend) are orchestrated by one Docker Compose file. Both images have health checks. Container logs are rotated.
* K2 — **Persistent data.** The SQLite file, its backups and the generated JWT secret live on one volume mounted at `/data`. This is a named volume by default, or a host directory via `DATA_VOLUME_PATH`. Removing or replacing containers never removes data.
* K3 — **HTTPS.** Certificates placed in `deployment/config/certs/` (any of `fullchain.pem`/`privkey.pem`, `fullchain1.pem`/`privkey1.pem`, `server.crt`/`server.key`, `cert.pem`/`key.pem`, in any subdirectory) are copied to the host, mounted read-only, validated, and used when `ENABLE_HTTPS=true`. Renewing a certificate needs a redeploy or an nginx restart, not an image rebuild.
* K4 — **Deploy CLI** (`deployment/`): `deploy`, `rollback`, `status` and `logs` against a target given as `[user@]host`, using the operator's own `ssh` (keys, agent and `~/.ssh/config` all work). `deploy`:
  1. checks SSH connectivity, the remote OS and CPU architecture, and the container runtime and compose command (Docker + `docker compose`/`docker-compose`, or Finch + `finch compose` on macOS, starting the Finch VM if needed; `sudo` is used when the user can't reach the Docker socket);
  2. optionally installs Docker on Linux hosts when `--install-docker` is given;
  3. builds versioned images locally for the remote architecture and streams them over SSH (`--build-mode local`, default), or uploads the source and builds on the host (`--build-mode remote`);
  4. validates the configuration and certificates, then uploads the Compose file, environment and certificates into a new release directory;
  5. starts the release, waits for both health checks, and **automatically rolls back** to the previous release if they don't pass, printing the container logs;
  6. records the release history on the host, keeps the last 5 releases, and prunes older images.
* K5 — `rollback` restarts the previous release and verifies its health. `status` shows releases and container health. `logs` shows (or follows) container logs, which is also where the first-run setup code appears. `update-certs` uploads renewed certificates and restarts nginx. `users` runs the user-administration CLI inside the API container. `--target local` runs any command on the current machine without SSH.
* K6 — On macOS hosts the CLI warns when Finch only forwards ports to localhost, and the repository includes a script that configures Finch for external access.
* K7 — Static assets have content-hashed names and are served with a one-year immutable cache. `index.html` is never cached.
* K8 — Nothing in the deployment depends on a particular host: the remote path, ports, hostnames and data location are all configuration.
* K9 — **Standalone binary and installers.** `npm run build:binary` builds `parsimony`, one executable carrying Node.js, the API server, the built web app and the migrations. Run on its own it behaves like `npm start`; `parsimony users …` and `parsimony demo-data` are the CLIs. `npm run build:installer` packages it for the platform it runs on: a Flatpak bundle (Linux), a DMG holding `Parsimony.app` (macOS), or an MSI (Windows). The installed app keeps its `.env`, database and backups in a per-user folder, and `parsimony app <command>` runs a CLI against that folder. Pushing a version tag builds and smoke-tests the binary on each platform, then attaches the installers to that tag's GitHub release.
* K10 — **Desktop app (macOS and Windows).** The installed app opens Parsimony in a window of its own, not in the browser. The window holds an embedded system web view (WKWebView on macOS, Microsoft Edge WebView2 on Windows) with no address bar, toolbar or other browser chrome, because the web app is fully navigable on its own.
  * The window goes straight to the local server at the host and port from the app's configuration (default `http://127.0.0.1:3001`). On a new installation the setup form already holds the one-time setup code. Until the server answers, the window shows "Starting Parsimony…".
  * Links to other sites open in the default browser. File inputs (statement imports) and downloads (exports) use the system's open and save dialogs. The app never opens a second window.
  * macOS: a Dock icon and the standard menu bar: Quit (⌘Q); Edit, so that undo, cut, copy, paste and select all work; View, with Reload (⌘R), Back (⌘[), Forward (⌘]) and full screen; and Window, with Minimize and Close (⌘W). Closing the window quits the app. The window's size and position are remembered.
  * Windows: no console window. Starting the app while its window is open brings that window forward. The web view's own data lives in `%LOCALAPPDATA%\Parsimony\WebView2`. If the WebView2 Runtime is missing (it ships with Windows 11 and current Windows 10), the app says where to get it.
  * The app is a minimal C program (`packaging/desktop/parsimony-desktop.c`) that needs nothing beyond the operating system.
* K11 — **Server lifetime in the desktop app.** The app starts the server as a child process. Quitting the app (menu, ⌘Q, closing the window) stops the server gracefully: it stops accepting requests, closes open connections and the database, and exits. A server that hasn't stopped within 5 seconds is terminated. The server also stops if the app itself is killed. If a Parsimony server is already running at the configured address (started from the command line, for instance), the window uses it and leaves it running on quit. If the server can't start, or stops on its own, the app shows the end of the server's output and quits.
* K12 — **Linux.** The app menu entry starts the server, unless it is already running, and opens it in the default browser (`parsimony app`). The server runs in the background until stopped.

### 7.4 UI and configuration
* N7 — The UI uses Cloudscape components exclusively, with no custom CSS beyond what Cloudscape requires.
* N7a — A table's empty state stacks its parts vertically and centres them: the title, then the optional explanation, then the optional action button (e.g. *Create payee*), each on its own line with space between them. The title never shares a line with, or touches, the button.
* N8 — Currency and locale for formatting are configurable (`CURRENCY`, default `CAD`; `LOCALE`, default `en-CA`) and are delivered to the UI by the API.
* N9 — `npm install && npm run dev` for development. `npm start` for single-process production. `npm test` passes on a clean checkout with no database present.
