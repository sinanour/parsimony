# Deploying Parsimony

## Guided setup

```bash
cd deployment
npm install
npm run setup
```

Setup asks where Parsimony should run:

| Target | What setup checks and asks |
|---|---|
| [Fly.io Sprite](#flyio-sprites) | The `sprite` CLI is installed and signed in; the Sprite's name |
| [Fly.io Machines](#flyio-machines) | `flyctl` is installed and signed in; app name, organization, region, volume size |
| [Docker Compose + Caddy](#docker-compose-with-caddy) | Docker or Finch runs here; the domain name; build here or pull the published image |
| [SSH host](#ssh-host) | `ssh` reaches the host (it tries); directory, where to build, ports, your certificate (it validates it) |

Then, for every target, it asks for the app's settings: currency and locale, the public address,
how often to back up and how many backups to keep, off-site backups (Amazon S3, Cloudflare R2,
Backblaze B2 or another S3-compatible service, step by step), and password-reset email (SMTP).
Running setup again offers your current answers as defaults; secrets stay as they are if you leave
them empty.

Setup saves the target in `deployment/.targets/<name>.json` and its settings and credentials in
`deployment/.targets/<name>.env` (mode 0600, git-ignored). It then offers to deploy and to create
the first administrator. The password goes to the server over stdin, never in a file or command line.

Afterwards:

| Command | |
|---|---|
| `npm run deploy` | Deploy the current code to the target |
| `npm run status` / `npm run logs [-- -f]` | State and server logs |
| `npm run users -- -- list` | User administration (`create`, `reset-password`, `set-role`) |
| `npm run rollback` | The previous release (SSH and Sprite targets; Fly and Compose explain how) |
| `npm run update-certs` | SSH targets: upload renewed certificates |
| `npm run targets` | List saved targets |

With more than one target, add `-- --profile <name>` (e.g. `npm run deploy -- --profile home`), or
pick one when asked.

Each target's settings come from its `.env` file, so change them by running `npm run setup` again.
The exception is SSH mode without setup (below), which keeps using `config/.env`.

Vercel and Netlify aren't offered: their functions have no persistent disk, so changes to the SQLite
database would be lost. Running there would need a hosted database and a rewrite of the data layer.

## SSH host

This is the original mode, and it works with or without setup: `npm run deploy -- --target host` reads
`config/.env` as before. Parsimony runs on one host as two containers:

* **frontend** (nginx): serves the web app, terminates HTTPS, and proxies `/api` to the backend. It's
  the only container with published ports.
* **backend** (Node.js): the API and the statement parsers. It keeps the SQLite database,
  backups and JWT secret on a persistent volume at `/data`.

The `deploy` CLI in this directory builds versioned images, ships them over SSH, starts them, checks
their health, and rolls back automatically on failure.

## Requirements

**On your machine:** Node.js 22.13+, an SSH client, and Docker or Finch for local image builds (or use
`--build-mode remote`).

**On the host:**

* Linux with Docker 20.10+ and the Compose plugin (or `docker-compose`). The SSH user must be in the
  `docker` group, or have passwordless `sudo` for docker. With `--install-docker`, the CLI installs
  Docker on a Linux host that has none, using Docker's official convenience script.
* or macOS with [Finch](https://github.com/runfinch/finch) (`brew install --cask finch && finch vm init`)
  or Docker Desktop.
* Key-based SSH access: `ssh you@host` must work without a password prompt.

## First deployment

```bash
cd deployment
npm install
cp config/.env.example config/.env
$EDITOR config/.env
```

At minimum, choose `HTTP_PORT`/`HTTPS_PORT`, and for anything reachable from a network, enable HTTPS:

1. Copy your certificate and private key into `config/certs/`. The supported file names are in
   [config/README.md](config/README.md); a Let's Encrypt `fullchain.pem` + `privkey.pem` works as-is.
2. Set `ENABLE_HTTPS=true`.

Then:

```bash
npm run deploy -- --target you@server.example.com
```

The CLI checks your configuration and certificate first, before it touches the host. When it finishes
it prints the URL. On a first install it also prints the **setup code**: open the URL and use the code
to create the first administrator. (Or set `ADMIN_EMAIL`/`ADMIN_PASSWORD` in `.env` before deploying.)

## Everyday commands

All commands take `--target`, plus `--port`, `--identity` and `--dir` when you need them.

| Command | What it does |
|---|---|
| `npm run deploy -- -t host` | Build and deploy a new release |
| `npm run deploy -- -t host --build-mode remote` | Build on the host instead (no local Docker needed) |
| `npm run rollback -- -t host` | Return to the previous release (run again to go further back) |
| `npm run status -- -t host` | Releases, containers, health, recent deploys |
| `npm run logs -- -t host [--service backend] [-f]` | Container logs |
| `npm run update-certs -- -t host` | Upload renewed certificates and restart nginx |
| `npm run users -- -t host -- list` | User CLI inside the container (`create`, `reset-password`, `set-role`) |

`--target local` runs any of these against this machine, without SSH.

## What's on the host

```
~/parsimony/                      # --dir (relative paths are under the SSH user's home)
  state.json                      # current release and history
  logs/deploy.log
  releases/<version>/             # last 5 releases: docker-compose.yml, .env (0600), certs/ (0700)
```

The data volume (`parsimony_parsimony-data`, or `DATA_VOLUME_PATH` if you set one) isn't in a release
directory. Deploys and rollbacks never touch it.

## Backups and restores

The API snapshots the database to `/data/backups/` on every start, so every deploy makes one. The
newest `BACKUP_KEEP` (default 10) are kept. See also [off-site backups](#off-site-backups). To copy the live database off the host:

```bash
ssh you@host 'docker cp parsimony-backend:/data/parsimony.sqlite -' > parsimony.tar   # finch cp on macOS
```

To **move an existing database** onto a new deployment: deploy once, stop the backend, copy the file
in, then start it again:

```bash
ssh you@host 'docker stop parsimony-backend'
scp parsimony.sqlite you@host:/tmp/
ssh you@host 'docker cp /tmp/parsimony.sqlite parsimony-backend:/data/parsimony.sqlite && docker start parsimony-backend && rm /tmp/parsimony.sqlite'
```

With `DATA_VOLUME_PATH` set to a host directory, you can copy files to and from that directory instead.

## macOS hosts with Finch

Finch forwards published ports to `127.0.0.1` on the Mac only. To reach Parsimony from other machines,
run this **on the Mac** once, with your ports:

```bash
./scripts/configure-finch-ports.sh 80 443
```

It keeps your other Finch settings, backs up `~/.finch/finch.yaml`, and restarts the VM. Then redeploy.
If external access still fails, Docker Desktop for Mac publishes ports on all interfaces without extra
setup. The deploy CLI warns when it detects a Finch host without this configuration.

## Security notes

* Only nginx is published. The API listens on a private container network, and runs as an
  unprivileged user with all other Linux capabilities dropped.
* With HTTPS enabled, HTTP requests redirect to HTTPS, HSTS is sent, and only TLS 1.2/1.3 are accepted.
* `.env` and certificates never go into images. They're uploaded with restrictive permissions and
  mounted read-only.
* Without HTTPS, passwords cross the network unencrypted. Only do that on a trusted network, or behind
  another TLS-terminating proxy. In that case set `BIND_ADDRESS=127.0.0.1` and make sure the proxy
  sends `X-Forwarded-Proto` and `X-Real-IP`.
* The API refuses state-changing requests from other sites (`Sec-Fetch-Site` / `Origin` checks).
  nginx forwards the browser's `Host` with its port as `X-Forwarded-Host`, so a non-default
  `HTTPS_PORT` works. If another proxy sits in front and rewrites the host, keep its `Host` header
  as the browser sent it or set `PUBLIC_URL` to the address users open.

## Running Compose by hand

`config/docker-compose.yml` also works without the CLI:

```bash
cd config && cp .env.example .env
docker compose -p parsimony up -d --build
```

## Other targets

`npm run setup` handles everything below. The manual steps are here for reference, and for running
without the setup tool. Fly and Compose use the single-container image
([`dockerfiles/Dockerfile`](dockerfiles/Dockerfile), published as `ghcr.io/sinanour/parsimony` by the
`Image` workflow when a `v*` tag is pushed). Sprites use no containers at all.

### Fly.io Sprites

A [Sprite](https://sprites.dev) is a persistent Linux VM that pauses after about 30 seconds without
traffic and resumes on the next request (within a second or two), so a household's books cost
almost nothing while nobody is looking at them. Its disk keeps the database between sleeps.

Requirements: the `sprite` CLI (`curl -fsSL https://sprites.dev/install.sh | sh`, then `sprite login`),
and a git checkout of this repository. Deploys use the **committed** `HEAD`. Use `npm run setup`, or the
script directly:

```bash
deployment/sprite/parsimony-sprite.sh deploy             # or: -s my-books, or SPRITE_NAME=my-books
```

With setup, the settings come from the target's `.env` and are uploaded on every deploy (`--config`).
Without it, they stay in `~/parsimony/config.env` on the Sprite, which you edit with `config`.

On the Sprite this installs Node.js if the Sprite's own is older than 22.13, builds the web app,
writes `~/parsimony/config.env` (first deploy only), and runs Parsimony as the Sprite service
`parsimony` on port 8080, which the Sprite's HTTPS URL routes to. A newly created Sprite's URL is
made public, since Parsimony signs users in itself. On a first install the script asks for the first
administrator's email and password.

| Command | What it does |
|---|---|
| `deploy` | Install the current commit and restart; rolls back if the new release isn't healthy |
| `url` / `status` | The address; release, service state and recent backups |
| `logs [-f]` | The server log |
| `users list`, `users create --email E --role ADMINISTRATOR`, `users reset-password --email E` | User administration |
| `config`, then `restart` | Edit and apply the settings (currency, `PUBLIC_URL`, SMTP, off-site backups, ...) |
| `rollback` | Switch to the previous release (again to switch back) |
| `backup [FILE]` | Download a fresh, consistent copy of the database |
| `import-db FILE` | Replace the database, e.g. to move from another host (the old one is kept in `backups/`) |

Notes:

* Set `PUBLIC_URL` (from `url`) with `config` if you want password-reset emails.
* `BACKUP_INTERVAL=24h` is preset, so the frequent restarts after sleeping don't rotate out your older
  backups. `sprite checkpoint create` also snapshots the whole Sprite, if you want a point to return to
  before an upgrade.
* The Sprite's proxy isn't documented to overwrite client-sent `X-Real-IP`, so `TRUST_PROXY` stays
  `false`. All visitors then share the per-IP sign-in limits, which is fine for a few users. Per-account
  lockouts still apply.

### Fly.io Machines

[`fly.toml`](../fly.toml) runs one machine with a volume, stopped when idle and started by the next
request. `npm run setup` creates the app and volume if needed, imports the settings as Fly secrets, and
deploys with Fly's remote builder (no local Docker needed). By hand, from the repository root, with
[`flyctl`](https://fly.io/docs/flyctl/install/):

```bash
fly launch --copy-config --no-deploy        # choose an app name and region
fly volumes create parsimony_data --size 1  # in the same region
fly deploy --ha=false                       # one machine: SQLite can't be shared between machines
fly ssh console -C "sh -c 'cd /app && su-exec parsimony npm run users -- create --email you@example.com --role ADMINISTRATOR'"
```

Settings go in `[env]` in `fly.toml`; secrets (SMTP and S3 keys) go in with `fly secrets set NAME=value`.
A setting removed in setup isn't unset on Fly; remove it with `fly secrets unset NAME --app <app>`.
Fly snapshots volumes daily. Off-site backups are still worth setting up.

#### Deploying from GitHub

[`.github/workflows/fly.yml`](../.github/workflows/fly.yml) tests the code and deploys it to an app that already
exists. It runs in two ways:

- **On a release:** pushing a version tag (`v1.2.3`) deploys the tagged commit, which must be on `main`. The
  installers are built by a separate workflow, so neither waits for the other or stops if the other fails.
- **By hand:** *Actions → Deploy to Fly.io → Run workflow* deploys the latest `main`.

Tagging a commit older than the one that is live, or re-running an old tag's workflow, puts that older code
on the server. To set it up:

1. Create a token that can manage this app and nothing else:
   `fly tokens create deploy --app <app> --name github-actions --expiry 8760h` (a year).
2. In the GitHub repository, under *Settings → Secrets and variables → Actions*, save the whole token as the
   secret `FLY_API_TOKEN`, and the app's name as the variable `FLY_APP`.

The settings stored as Fly secrets are kept, and take precedence over `[env]` in `fly.toml`. The rest of
`fly.toml`, the machine's size included, is applied as committed. The workflow stops before deploying unless the
app has exactly one volume named `parsimony_data`, so it can't start on an empty database. Anyone who can
push to the repository can use the token. To revoke it: `fly tokens list --app <app>`, then `fly tokens revoke <id>`.

### Docker Compose with Caddy

For a VPS, home server or NAS that has a domain name pointing at it, with ports 80 and 443 reachable.
[Caddy](https://caddyserver.com) gets and renews the certificate itself. Run `npm run setup` on that
machine, or by hand:

```bash
cd deployment/compose
cp .env.example .env          # set PARSIMONY_DOMAIN and PUBLIC_URL
docker compose up -d          # add --build to build from this checkout instead of pulling the image
docker compose exec -u parsimony parsimony npm run users -- create --email you@example.com --role ADMINISTRATOR
```

Upgrade with `docker compose pull && docker compose up -d`. Caddy overwrites the forwarded headers, so
`TRUST_PROXY=true` is safe here.

## Off-site backups

The automatic backups (on start, and every `BACKUP_INTERVAL`) live next to the database, so they
don't survive losing the disk. To also upload each one to S3-compatible storage, set:

```bash
BACKUP_S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com   # the service's endpoint, without the bucket
BACKUP_S3_REGION=auto                                              # your bucket's region; "auto" for R2
BACKUP_S3_BUCKET=parsimony-backups
BACKUP_S3_ACCESS_KEY_ID=...
BACKUP_S3_SECRET_ACCESS_KEY=...
BACKUP_S3_PREFIX=parsimony/                                        # optional
```

This works with AWS S3 (`https://s3.<region>.amazonaws.com`), Cloudflare R2, Backblaze B2
(`https://s3.<region>.backblazeb2.com`) and other services that accept path-style requests. Use a
**private** bucket and a key that can only write to it, and set a lifecycle rule on the bucket to
expire old backups. The backups are your full books, unencrypted. Upload failures are logged and never
stop the server. Each upload is a single request, which is fine for databases up to a few gigabytes.

## Development

```bash
npm test          # unit tests for config validation, certificates, release state, host detection
npm run typecheck
```
