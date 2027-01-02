# Parsimony

Self-hosted bookkeeping for a household or a small business. It covers bank and credit-card accounts,
bills and payments, statement imports, expense and deposit categorization, auto-categorization rules,
and reports. Data stays in one SQLite file on your machine or server. Several people can share the
books with different roles, over HTTPS.

![The Parsimony dashboard: uncategorized expenses, unreviewed deposits, bills due and the Huqúqu'lláh payment estimate](docs/screenshots/dashboard.png)

* **Accounts & bills**: accounts with their card numbers, payees with billing frequency, payment
  history, and what's due next.
* **Transactions**: fast, filterable lists of expenses and deposits with inline and bulk editing.
* **Statement import**: upload CSV/PDF statements, preview with duplicate detection, then commit.
* **Statement formats & PDF layouts**: teach Parsimony a new bank's statements from the browser. Map
  CSV columns, or have a PDF layout inferred from a few sample statements, then check and adjust it
  on the statements' pages: drag the column boundaries and see the transactions update. No code
  changes are needed.
* **Rules**: "description contains X → category Y", with a dry run before applying.
* **Reports**: monthly spending, payment totals, statement coverage, a business-account export for your
  accountant, and a Huqúqu'lláh calculation.
* **Multi-user**: Administrator / Editor / Read-only roles, sessions you can revoke, an audit log, and
  optional password reset by email.

Built with React + [Cloudscape](https://cloudscape.design/) and Node.js. Docs:
[spec](docs/SPEC.md) · [design](docs/DESIGN.md) · [deployment](deployment/README.md).

## Repository layout

```
backend-api/    API server, SQLite migrations, auth, statement parsers, tests
web-frontend/   React single-page app
deployment/     Dockerfiles, nginx, Compose (+ Caddy), a CLI that deploys over SSH, and Fly.io Sprite scripts
shared/         API types used by both sides
scripts/        Building and smoke-testing the standalone binary, and packaging it as installers
packaging/      Flatpak manifest, macOS app bundle, Windows Installer sources, and the desktop app (C)
docs/           Specification, design and README screenshots
```

## A quick tour

**Transactions.** Expenses and deposits are filterable by text, scope (personal / corporate), account,
category and date. A category, exemption or comment can be edited in place, and several rows at once
with **Actions**.

![The expenses list with filters, categories, exemptions and uncategorized rows flagged](docs/screenshots/expenses.png)

**Importing statements.** Drop in CSV or PDF statements, and each file is read with the statement
format its name matches. The preview shows what will be added, flags records that already exist, and
warns when something doesn't add up. Nothing is written until you confirm.

![Import preview of a PDF statement, with totals, the date range and a duplicate-check warning](docs/screenshots/import-preview.png)

**Reports.** Monthly spending, payment totals per year and payee, statement coverage per account, a
business-account export for your accountant, a business profit and loss statement by fiscal year, fiscal
quarter or any date range (with PDF export), and the Huqúqu'lláh report with its payment estimate, charts, and
income and expense breakdowns.

![The Huqúqu'lláh report: period, payment estimate, and income and expense charts](docs/screenshots/huquq-report.png)

## Run it on your computer

Requirements: **Node.js 22.13+** (24 LTS recommended).

```bash
npm install
npm run demo-data -w backend-api     # optional: load a small fictional dataset
npm start                            # builds the UI and serves everything on http://127.0.0.1:3001
```

On first start the server prints a **setup code**. Open the app, enter the code, and create the first
administrator. To skip that step, set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env` before the first start.

For development, `npm run dev` runs the API with auto-reload on :3001 and Vite on
http://localhost:5173.

The database is created at `data/parsimony.sqlite`. A backup is written to `data/backups/` on every
start (the newest 10 are kept). To use an existing database, point `DATABASE_PATH` at it. Missing
tables are added, and existing data is left alone.

## Deploy

Parsimony is one Node.js process and one SQLite file, so a very small machine is enough. The guided
setup asks where to run it, checks the tools and sign-in that target needs, asks for its settings and
credentials, and deploys:

```bash
cd deployment && npm install
npm run setup
```

| Target | Best for | Cost (approx.) |
|---|---|---|
| Fly.io Sprite | A few people, occasional use: sleeps when idle, wakes on the next visit | Pay per second of use |
| Fly.io Machines | The same, from the Docker image, with Fly's daily volume snapshots | A few dollars a month |
| Docker Compose + Caddy | Your own VPS, home server or NAS with a domain name; automatic HTTPS | The machine |
| SSH host | Any Linux host or Mac with Docker/Finch; versioned releases, rollback, your own certificates | The machine |

After setup, `npm run deploy`, `status`, `logs`, `users` and `rollback` work on the saved target (add
`-- --profile <name>` when you have several). The original SSH mode still works without setup:
`npm run deploy -- --target you@your-server` with `deployment/config/.env`. Details for each target
are in [deployment/README.md](deployment/README.md).

Vercel and Netlify aren't supported: their functions have no persistent disk, so the SQLite database
would lose its changes.

Whatever you choose, set up [off-site backups](deployment/README.md#off-site-backups) (setup offers
it): the built-in ones live on the same disk as the database.

### Docker

The single-container image serves both the web app and the API:

```bash
docker run -d -p 127.0.0.1:3001:3001 -v parsimony-data:/data ghcr.io/sinanour/parsimony:latest
```

Put it behind something that terminates HTTPS before exposing it; the Compose + Caddy setup does that
for you.

### Desktop installers

Each [release](https://github.com/sinanour/parsimony/releases) includes an installer for Linux
(a Flatpak bundle for x86_64 and aarch64), macOS (a DMG for Apple Silicon and Intel) and Windows (an
MSI for x64). Each one carries the server, the web app and Node.js, so the machine needs nothing else.

| Platform | Install | Start |
| -------- | ------- | ----- |
| Linux | `flatpak install --user parsimony-<version>-linux-x86_64.flatpak` | **Parsimony** in the app menu |
| macOS | Open the DMG and drag **Parsimony** to Applications | **Parsimony** in Applications |
| Windows | Run the MSI | **Parsimony** in the Start menu |

On macOS and Windows, Parsimony opens in a window of its own and runs its server on
http://127.0.0.1:3001 in the background. On a new installation the setup form already holds the one-time
setup code. Quitting the app (⌘Q, or closing the window) stops the server cleanly. On Linux, starting
it runs the server and opens it in your browser; starting it again while it runs just opens the browser.
The app keeps its `.env`, database and backups in its own folder:

| Platform | Folder |
| -------- | ------ |
| Linux | `~/.var/app/io.github.sinanour.Parsimony/data/parsimony` |
| macOS | `~/Library/Application Support/Parsimony` |
| Windows | `%LOCALAPPDATA%\Parsimony` |

On Linux the server keeps running in the background: stop it with
`flatpak kill io.github.sinanour.Parsimony`. The Windows app needs the Microsoft Edge WebView2 Runtime,
which comes with Windows 11 and current versions of Windows 10.

The command-line tools work on that folder through `parsimony app`:

```bash
parsimony app users list                                     # Windows (the MSI puts parsimony on the PATH)
/Applications/Parsimony.app/Contents/MacOS/parsimony app users list   # macOS
flatpak run io.github.sinanour.Parsimony users list         # Linux
```

The installers aren't notarized by Apple or signed for Windows. On macOS, run
`xattr -dr com.apple.quarantine /Applications/Parsimony.app` once after installing. On Windows, choose
**More info → Run anyway** when SmartScreen stops the installer.

### Building the binary and installers

`parsimony` is a single executable with the server, the web app and Node.js. Run on its own, it
behaves like `npm start`:

```bash
./parsimony                  # serves everything on http://127.0.0.1:3001
./parsimony users list       # the same commands as `npm run users -- …`
./parsimony demo-data        # load the fictional dataset into an empty database
./parsimony --help
```

Settings then come from the environment and from a `.env` file in the **current directory**. Relative
paths, including the default `DATA_DIR` (`./data`), are resolved against the current directory too.

To build the binary and the installer for the computer you're on, you need Node.js 26+, plus:

* on Linux, `flatpak` and `flatpak-builder`;
* on macOS, the Xcode Command Line Tools (`clang`);
* on Windows, the [WiX Toolset 5](https://wixtoolset.org) `wix` command and Visual Studio or its Build Tools with the C++ workload.

On macOS and Windows the installer also contains the desktop app,
[packaging/desktop/parsimony-desktop.c](packaging/desktop/parsimony-desktop.c): a small C program that
shows Parsimony in the system's web view and runs the server.

```bash
npm install
npm run build:binary         # → build/binary/parsimony (parsimony.exe on Windows)
npm run smoke:binary         # starts it against an empty directory and checks it works
npm run build:installer      # → build/installer/parsimony-<version>-<os>-<arch>.flatpak, .dmg or .msi
```

Pushing a version tag (`git tag v1.2.3 && git push origin v1.2.3`) runs
[.github/workflows/release.yml](.github/workflows/release.yml). It builds and smoke-tests the binary
on each platform, packages it as that platform's installer, then attaches the installers and a
`SHA256SUMS.txt` file to that tag's GitHub release. The same tag also deploys that version to Fly.io (see
[Deploying from GitHub](deployment/README.md#deploying-from-github)).

## Configuration

Settings come from environment variables. For local runs, put them in `.env` at the repository root
(see [`.env.example`](.env.example)). The most common ones:

| Variable | Default | |
|---|---|---|
| `DATABASE_PATH` | `data/parsimony.sqlite` | SQLite file |
| `DATA_DIR` | `data` | Backups and the generated JWT secret live here too |
| `HOST` / `PORT` | `127.0.0.1` / `3001` | |
| `CURRENCY` / `LOCALE` | `CAD` / `en-CA` | Formatting in the UI |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | — | Creates the first administrator if no users exist |
| `JWT_SECRET` | generated | ≥ 32 characters; otherwise generated into `DATA_DIR/jwt-secret` |
| `ACCESS_TOKEN_TTL` / `REFRESH_TOKEN_TTL` | `15m` / `7d` | |
| `SMTP_*`, `PUBLIC_URL` | — | Enables "Forgot password?" (both are required). `PUBLIC_URL` is also always accepted as the app's own origin by the cross-site check |
| `HEAVY_RATE_LIMIT_PER_MINUTE` | `30` | Per user: statement parse/commit, rule runs and dry runs, statement-format and PDF-layout saves, PDF-layout analysis and tests |
| `IMPORT_MAX_RECORDS` | `10000` | Most records one statement parse or import commit may hold |
| `RULES_MAX_PER_SCOPE` | `2000` | Most categorization rules per scope (personal / business) |
| `BACKUP_KEEP` | `10` | Backups kept in `DATA_DIR/backups` |
| `BACKUP_INTERVAL` | `0` | `0` backs up on every start. A duration such as `24h` backs up at most that often (and always before migrations), on start and while running; use it on hosts that sleep when idle |
| `BACKUP_S3_ENDPOINT`, `_BUCKET`, `_REGION`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_PREFIX` | — | Also uploads each backup to S3-compatible storage (see [off-site backups](deployment/README.md#off-site-backups)) |
| `TRUST_PROXY` | `false` | Set `true` only behind a reverse proxy that sets `X-Real-IP` / `X-Forwarded-Proto` / `X-Forwarded-Host` |

## Users and roles

| Role | Can |
|---|---|
| Administrator | Everything, plus managing users and reading the audit log |
| Editor | View and change all data, import statements, run rules |
| Read-only | View data and reports; account numbers (including those in account names, payees and descriptions) are masked |

Administrators manage users under **Administration → Users**. If nobody can sign in, use the CLI on
the server:

```bash
npm run users -- list
npm run users -- reset-password --email you@example.com
npm run users -- create --email you@example.com --role ADMINISTRATOR
# on a deployed host, from deployment/:
npm run users -- --target you@your-server -- reset-password --email you@example.com
```

## Statement imports

The statement format is chosen from the uploaded file's name, using the formats under **Administration
→ Statement formats** (when several patterns match, the longest wins). If a file's name matches no
pattern (e.g. a generic "statement.pdf"), the preview lets you pick the format to read it with. Built in: RBC (Visa and bank,
CSV and PDF), CIBC, BMO, American Express, Citi, Capital One and Coast Capital. Built-in formats can
be edited like any other.

* **CSV statements**: create a format, optionally give it a file-name pattern, say whether it's a credit card or
  bank account export, and map the columns (by position or by header title). A sample file can be
  previewed in the editor to find the column numbers.
* **PDF statements**: create a format, optionally with a file-name pattern, and choose the **PDF layout** that
  reads it. Several formats can share one layout, e.g. personal and business cards from the same bank.
* A format without a file-name pattern is never picked automatically; choose it on the import page.

Many credit-card exports contain no account number. For those, either pick the account when
importing, or set **Statement file name contains** on the account (e.g. `rbc personal visa`). Uploads
whose name contains that text then go to that account. Bank statements are matched to an account by
the account number read from the statement.

### PDF layouts

A PDF layout describes how one family of PDF statements is read. Layouts are stored as data in
the database and run by one generic PDF engine, so supporting a new bank's PDFs needs no code. Editors
and administrators manage them under **Administration → PDF Layouts**. Layouts for RBC bank account and
RBC Visa statements are built in.

![The PDF layouts list, with the statement kind and transaction columns of each layout](docs/screenshots/pdf-layouts.png)

**Create a layout from sample statements.** Choose **Create layout → From sample PDFs** and upload up
to 5 statements of the same kind (several months from the same account work best). Parsimony works
out whether they are bank or credit-card statements, the column boundaries on odd and even pages,
the date format, which columns hold the description, debits and credits (or one signed amount), how
rows are grouped, the statement period, the account number (or each account's, when a statement holds
several) and the totals. A total is only proposed
when it matches the sum of the transactions found in every sample. Samples are read in memory and
never stored.

![Starting a new PDF layout from two sample statements](docs/screenshots/pdf-layout-start.png)

**Check and adjust it.** The result opens in the editor, with notes on anything that couldn't be
inferred. On a wide screen, the sample statement takes most of the page and the layout's settings sit
in a panel beside it. Drag the divider to resize the panel; each side scrolls on its own. On a narrow
screen the settings come first and the sample below them. Every part of the layout can be changed:

* **Basics**: name, description, and statement kind. On a *bank account* layout, money in becomes a
  deposit. On a *credit card* layout, credits are refunds and card payments are skipped.
* **Page grid**: column boundaries in points (separately for odd and even pages if the margins
  alternate), the row band height, and characters to strip (such as `,` and `$`).
* **Statement period**: the text before the dates, the word between them, and their date format.
  If statements show only the date they end on (`Statement date: January 14, 2026`), choose *Only the end
  date* and enter the text before it; transactions are then dated in the 11 months up to that date.
  Date formats use Microsoft Excel's date codes (`yyyy-mm-dd`, `mmm d, yyyy`, `dd/mm/yy`); the ⓘ button
  next to every date format field explains them, and the field shows the dates a format reads as you type.
  This is needed when transaction dates have no year.
* **Transactions**: the date column and format, the description column, the amount columns, and the
  row style: either *every transaction has its own date*, or *a date starts a day's transactions*.
  Amounts are plain numbers (`1234.56`, `-28.30`) unless the statement writes them otherwise: a custom
  number format in Microsoft Excel's codes then says how, e.g. `0.00;0.00 "CR"` for credits marked "CR" or
  `#,##0.00;(#,##0.00)` for negatives in parentheses. The ⓘ button next to the field explains the codes.
* **Statement fields**: label rules that read the account number and the total debits and credits.
  If the statement lists both totals on one line (`Nov 18  Closing totals  1,565.00  4,227.23`), choose *Total
  debits and credits (one line)* and enter its label (`Closing totals`). The totals are read from the debit and
  credit columns and checked against the transactions, and the line itself is never imported as one.
* **Accounts**: for statements that hold several accounts (chequing, savings, a child's account…), each
  under its own account number, the format of that number, e.g. `############ (###)` (`#` is a digit).
  Each account's transactions are imported to the account with that number, and each section's totals are
  checked on their own. Accounts you don't track in Parsimony are skipped, with a warning naming their numbers.

The editor warns when text the layout looks for, such as a date format, contains one of the characters to
remove: that character is taken out of the statement first, so the text could never match.

![The PDF layout editor: the sample statement with its columns on the left, the layout's settings in a resizable panel on the right](docs/screenshots/pdf-layout-editor.png)

**Adjust the columns on the page.** The sample is shown as it prints, one page at a time. Use the page
buttons to move between pages (odd and even pages can have their own boundaries) and the zoom buttons
to enlarge it. Each column the page grid cuts is shaded in its own colour and titled with what the
layout reads from it, e.g. *1 · Date*, *2 · Description* or *5 · not read*. Every column boundary is a
dashed line. Drag it left or right to move that boundary: while you drag, a label names the two columns
it separates and its position in points. A boundary can also be focused and moved with the arrow keys
(hold Shift for 10 points). The rows the statement period, account number and totals were read from
are outlined in their own colours, and the legend above the page links to the page each is on. With
several samples, choose which one to show; samples can also be added here, including to a layout
started by hand.

<img src="docs/screenshots/pdf-layout-preview.png" width="500" alt="Dragging the boundary between the description and debit columns on a sample statement, with the statement period, account number and totals outlined">

**Check the results.** After every change, whether a dragged boundary or an edited setting, the samples
are read again and the results below the page update. They show the statement period, the fields that
were read, the transactions, and any warnings (for example, transactions that don't add up to a statement
total). A layout with errors isn't tested until they're fixed; the last results stay in view meanwhile.

<img src="docs/screenshots/pdf-layout-results.png" width="500" alt="What the layout read from the sample: the statement period, account number and totals, and its eight transactions">

After saving, create a PDF statement format that uses the layout, or choose **Create PDF layout**
from the layout picker in the statement format dialog. That opens the editor and returns to the
dialog with the new layout selected. Editing a layout changes how every format that uses it reads
statements from then on. A layout that is still used by a format can't be deleted.

## Tests

```bash
npm test               # backend API + auth tests (temporary databases), and deployment unit tests
npm run typecheck
```

The tests never touch your data. To also check that the rule engine matches the original Python
categorizer, set `LEGACY_CATEGORIZER=/path/to/expense_categorizer.py` and
`PARITY_DB=/path/to/a/database.sqlite`. To compare the statement parsers with the original
`statement_parser.py` on your own statements, also set `LEGACY_STATEMENT_PARSER=/path/to/statement_parser.py`
and `STATEMENT_SAMPLES=/path/to/a/folder/of/statements` (needs Python with `pdfminer.six`; the database
is copied, never modified).

## Notes

* Exemptions: values **≤ 1** are a fraction of the amount; values **> 1** are a fixed amount.
* Rules run in order, and the first match wins.
* Accounts and payees that are in use can't be deleted (the schema would cascade the delete to their
  transactions). Deactivate them instead.

## License

[MIT](LICENSE)
