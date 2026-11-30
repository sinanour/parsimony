#!/usr/bin/env bash
# Runs on the Sprite (started by parsimony-sprite.sh deploy). Installs the release unpacked in
# ~/parsimony/staging, then (re)starts the "parsimony" service and checks its health. If the new
# release doesn't come up, the previous one is put back.
#
# Layout:
#   ~/parsimony/app/          current release        ~/parsimony/data/        database, backups, JWT secret
#   ~/parsimony/app.prev/     previous release       ~/parsimony/config.env   settings (created once, 0600)
#   ~/parsimony/node/         Node.js, when the Sprite's own is too old
set -euo pipefail

ROOT="$HOME/parsimony"
STAGING="$ROOT/staging"
APP="$ROOT/app"
PREV="$ROOT/app.prev"
SERVICE=parsimony
PORT=8080
NODE_MAJOR=24
MIN_NODE=22.13

log() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

[ -d "$STAGING" ] || die "no release in $STAGING"
command -v sprite-env >/dev/null || die "sprite-env not found: this script runs on a Fly.io Sprite"
mkdir -p "$ROOT/data"
chmod 0700 "$ROOT/data"

# ---------- Node.js ----------
export PATH="$ROOT/node/bin:$PATH"
node_ok() {
  command -v node >/dev/null || return 1
  node -e "const [a,b]=process.versions.node.split('.').map(Number); const [x,y]='$MIN_NODE'.split('.').map(Number); process.exit(a>x||(a===x&&b>=y)?0:1)"
}
if ! node_ok; then
  log "Installing Node.js $NODE_MAJOR (found: $(node --version 2>/dev/null || echo none); need $MIN_NODE+)"
  case "$(uname -m)" in
    x86_64) ARCH=x64 ;;
    aarch64 | arm64) ARCH=arm64 ;;
    *) die "unsupported CPU: $(uname -m)" ;;
  esac
  BASE="https://nodejs.org/dist/latest-v$NODE_MAJOR.x"
  TMP="$(mktemp -d)"
  curl -fsSL "$BASE/SHASUMS256.txt" -o "$TMP/SHASUMS256.txt"
  TARBALL="$(grep -oE "node-v[0-9.]+-linux-$ARCH\.tar\.gz$" "$TMP/SHASUMS256.txt" | head -1)"
  [ -n "$TARBALL" ] || die "no Node.js $NODE_MAJOR build for linux-$ARCH"
  curl -fsSL "$BASE/$TARBALL" -o "$TMP/$TARBALL"
  (cd "$TMP" && grep " $TARBALL\$" SHASUMS256.txt | sha256sum -c - >/dev/null) || die "Node.js download failed its checksum"
  rm -rf "$ROOT/node.new"
  mkdir -p "$ROOT/node.new"
  tar -xzf "$TMP/$TARBALL" -C "$ROOT/node.new" --strip-components=1
  rm -rf "$ROOT/node" "$TMP"
  mv "$ROOT/node.new" "$ROOT/node"
fi
log "Node.js $(node --version)"

# ---------- build ----------
cd "$STAGING"
log "Installing dependencies and building the web app"
npm ci --no-audit --no-fund --loglevel=error
npm run build --workspace web-frontend --silent
find web-frontend/dist -name '*.map' -delete
log "Keeping only the server's runtime dependencies"
rm -rf node_modules backend-api/node_modules web-frontend/node_modules
npm ci --omit=dev --workspace backend-api --include-workspace-root=false --no-audit --no-fund --loglevel=error

# ---------- configuration (first deploy only; never overwritten) ----------
if [ ! -f "$ROOT/config.env" ]; then
  log "Writing $ROOT/config.env"
  (umask 077 && cp "$STAGING/deployment/sprite/config.env.example" "$ROOT/config.env")
fi

# ---------- switch releases ----------
service_exists() { sprite-env services get "$SERVICE" >/dev/null 2>&1; }

healthy() {
  for _ in $(seq 1 60); do
    curl -fsS -o /dev/null "http://127.0.0.1:$PORT/api/health" 2>/dev/null && return 0
    sleep 0.5
  done
  return 1
}

if service_exists; then
  log "Stopping the running release"
  sprite-env services stop "$SERVICE" >/dev/null || true
fi
rm -rf "$PREV"
[ -d "$APP" ] && mv "$APP" "$PREV"
mv "$STAGING" "$APP"

if service_exists; then
  sprite-env services start "$SERVICE" >/dev/null
else
  log "Creating the $SERVICE service (port $PORT)"
  sprite-env services create "$SERVICE" --cmd /bin/bash --args "$APP/deployment/sprite/run.sh,$ROOT,server" --http-port "$PORT" >/dev/null
fi

if healthy; then
  log "Parsimony is running"
  exit 0
fi

echo "The new release did not become healthy. Last log lines:" >&2
tail -n 30 "/.sprite/logs/services/$SERVICE.log" >&2 2>/dev/null || true
if [ -d "$PREV" ]; then
  log "Putting the previous release back"
  sprite-env services stop "$SERVICE" >/dev/null || true
  rm -rf "$ROOT/app.failed"
  mv "$APP" "$ROOT/app.failed"
  mv "$PREV" "$APP"
  sprite-env services start "$SERVICE" >/dev/null
  healthy && log "The previous release is running again" || echo "The previous release did not come up either." >&2
fi
exit 1
