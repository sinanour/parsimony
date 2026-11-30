#!/usr/bin/env bash
# Deploys and manages Parsimony on a Fly.io Sprite (https://sprites.dev), using the `sprite` CLI.
# The Sprite sleeps when nobody is using it and wakes on the next request; the database stays on its disk.
#
#   deployment/sprite/parsimony-sprite.sh deploy [-s NAME]   # create the Sprite if needed, install, start
#   deployment/sprite/parsimony-sprite.sh help               # every command
set -euo pipefail

NAME="${SPRITE_NAME:-parsimony}"
CONFIG=""
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# Run remotely through `bash -c`, so $HOME is the Sprite's.
REMOTE_ROOT='"$HOME/parsimony"'
RUN="bash $REMOTE_ROOT/app/deployment/sprite/run.sh $REMOTE_ROOT"

log() { printf '==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<EOF
Usage: $(basename "$0") <command> [-s NAME] [arguments]

Commands:
  deploy [--config F]  Create the Sprite if it doesn't exist, install this checkout's HEAD commit, and
                       (re)start Parsimony. On a first install, offers to create the first administrator.
                       --config uploads F as the settings (otherwise they're kept; a new Sprite gets the
                       defaults from config.env.example). \`npm run setup\` in deployment/ writes F for you.
  url                  Show the Sprite's address.
  status               Service state, release and recent backups.
  logs [-f]            The server log (-f to follow).
  users <args>         User administration, e.g. "users list" or
                       "users create --email you@example.com --role ADMINISTRATOR".
  config               Edit the settings (~/parsimony/config.env on the Sprite), then run "restart".
  restart              Restart the server.
  rollback             Switch back to the previous release.
  backup [FILE]        Download a fresh copy of the database (default: ./parsimony-<name>-<time>.sqlite).
  import-db FILE       Replace the Sprite's database with FILE (the current one is kept in backups/).

-s NAME (or SPRITE_NAME) picks the Sprite; the default is "parsimony".
EOF
}

COMMAND="${1:-help}"
[ $# -gt 0 ] && shift
ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    -s | --sprite) NAME="${2:?-s needs a name}"; shift 2 ;;
    --config) CONFIG="${2:?--config needs a file}"; shift 2 ;;
    *) ARGS+=("$1"); shift ;;
  esac
done
set -- ${ARGS[@]+"${ARGS[@]}"}

case "$COMMAND" in help | -h | --help) usage; exit 0 ;; esac
command -v sprite >/dev/null || die "the sprite CLI is not installed: curl -fsSL https://sprites.dev/install.sh | sh, then sprite login"

# Runs a bash script on the Sprite. Extra arguments become $1, $2, ... there.
remote() {
  local script="$1"
  shift
  # </dev/null: a command that doesn't forward input mustn't swallow input meant for a later one.
  sprite exec -s "$NAME" -- bash -c "set -euo pipefail; $script" parsimony-sprite "$@" </dev/null
}
# The same, with this terminal's stdin forwarded (a TTY when interactive, else a pipe).
remote_io() {
  local script="$1" mode=--stdin
  shift
  [ -t 0 ] && [ -t 1 ] && mode=--tty
  sprite exec -s "$NAME" "$mode" -- bash -c "set -euo pipefail; $script" parsimony-sprite "$@"
}

# `sprite list --json` names every Sprite; exec is the fallback should its format differ.
sprite_exists() {
  sprite list --json 2>/dev/null </dev/null | grep -Eq "\"name\" *: *\"$NAME\"" ||
    sprite exec -s "$NAME" -- true </dev/null >/dev/null 2>&1
}

require_installed() {
  remote "test -f $REMOTE_ROOT/app/deployment/sprite/run.sh" 2>/dev/null ||
    die "Parsimony isn't installed on Sprite \"$NAME\" yet; run: $(basename "$0") deploy -s $NAME"
}

create_first_admin() {
  # The setup wizard asks for the administrator itself.
  [ -n "${PARSIMONY_SKIP_ADMIN_PROMPT:-}" ] && return 0
  if ! remote "$RUN users list" 2>/dev/null | grep -q '^No users yet'; then return 0; fi
  if ! [ -t 0 ]; then
    echo
    echo "No users exist yet. Create the first administrator with:"
    echo "  $(basename "$0") users create --email you@example.com --role ADMINISTRATOR -s $NAME"
    return 0
  fi
  echo
  log "No users exist yet. Create the first administrator now (leave the email empty to skip)."
  local email password again
  read -r -p "Email: " email
  if [ -z "$email" ]; then
    echo "Skipped. Later: $(basename "$0") users create --email you@example.com --role ADMINISTRATOR -s $NAME"
    return 0
  fi
  while true; do
    read -r -s -p "Password (at least 8 characters): " password && echo
    read -r -s -p "Repeat password: " again && echo
    [ "$password" = "$again" ] && break
    echo "The passwords do not match."
  done
  # The password goes over stdin, never on a command line.
  printf '%s\n' "$password" | sprite exec -s "$NAME" --stdin -- bash -c "$RUN users create --email \"\$1\" --role ADMINISTRATOR" parsimony-sprite "$email"
}

cmd_deploy() {
  git -C "$REPO" rev-parse --verify HEAD >/dev/null 2>&1 || die "$REPO is not a git checkout with a commit"
  local commit created=false
  commit="$(git -C "$REPO" rev-parse --short HEAD)"
  if [ -n "$(git -C "$REPO" status --porcelain --untracked-files=no)" ]; then
    echo "note: uncommitted changes are not deployed; deploying commit $commit" >&2
  fi

  if [ -n "$CONFIG" ]; then
    [ -f "$CONFIG" ] || die "no such file: $CONFIG"
  fi
  if ! sprite_exists; then
    log "Creating Sprite \"$NAME\""
    sprite create --skip-console "$NAME"
    created=true
  fi

  if [ -n "$CONFIG" ]; then
    log "Uploading the settings"
    sprite exec -s "$NAME" --stdin -- bash -c 'set -euo pipefail; R="$HOME/parsimony"; mkdir -p "$R"
      (umask 077; cat > "$R/config.env.new"); mv "$R/config.env.new" "$R/config.env"' <"$CONFIG"
  fi

  log "Uploading commit $commit"
  git -C "$REPO" archive --format=tar HEAD | gzip -c |
    sprite exec -s "$NAME" --stdin -- bash -c 'set -euo pipefail
      R="$HOME/parsimony"; rm -rf "$R/staging"; mkdir -p "$R/staging"
      tar -xzf - -C "$R/staging"
      printf "%s\n" "$1" > "$R/staging/RELEASE"' parsimony-sprite "$commit $(date -u +%Y-%m-%dT%H:%M:%SZ)"

  remote "bash $REMOTE_ROOT/staging/deployment/sprite/install.sh"

  if $created; then
    # Parsimony has its own sign-in; the Sprite's URL is private to your Fly.io organization by default.
    log "Making the Sprite's URL public (Parsimony's own sign-in protects it)"
    sprite url update -s "$NAME" --auth public
  fi
  create_first_admin
  echo
  cmd_url
}

cmd_url() {
  sprite url -s "$NAME" || echo "(run: sprite info -s $NAME)"
}

cmd_status() {
  require_installed
  remote 'R="$HOME/parsimony"
    echo "Release:  $(cat "$R/app/RELEASE" 2>/dev/null || echo unknown)"
    echo "Previous: $(cat "$R/app.prev/RELEASE" 2>/dev/null || echo none)"
    echo; sprite-env services get parsimony || true
    echo; echo "Newest backups:"; ls -1t "$R/data/backups" 2>/dev/null | head -5 || echo "  none yet"
    echo; df -h "$R/data" | tail -1'
}

cmd_logs() {
  require_installed
  local follow=""
  [ "${1:-}" = "-f" ] && follow="-f"
  remote "tail -n 200 $follow /.sprite/logs/services/parsimony.log"
}

cmd_users() {
  require_installed
  [ $# -gt 0 ] || die 'usage: users list | users create --email EMAIL --role ADMINISTRATOR|EDITOR|READ_ONLY | users reset-password --email EMAIL'
  remote_io "$RUN users \"\$@\"" "$@"
}

cmd_config() {
  require_installed
  sprite exec -s "$NAME" --tty -- bash -c 'f="$HOME/parsimony/config.env"; if command -v nano >/dev/null; then nano "$f"; else vi "$f"; fi'
  echo "Run \"$(basename "$0") restart -s $NAME\" to apply changes."
}

# Appended to a remote script: waits up to 30 s for the health check.
WAIT_HEALTHY='
  for _ in $(seq 1 60); do curl -fsS -o /dev/null http://127.0.0.1:8080/api/health 2>/dev/null && { echo "Parsimony is running"; exit 0; }; sleep 0.5; done
  echo "Parsimony did not become healthy; see: parsimony-sprite.sh logs" >&2; exit 1'

cmd_restart() {
  require_installed
  remote "sprite-env services restart parsimony >/dev/null; $WAIT_HEALTHY"
}

cmd_rollback() {
  require_installed
  remote 'R="$HOME/parsimony"
    [ -d "$R/app.prev" ] || { echo "There is no previous release." >&2; exit 1; }
    sprite-env services stop parsimony >/dev/null || true
    mv "$R/app" "$R/app.swap" && mv "$R/app.prev" "$R/app" && mv "$R/app.swap" "$R/app.prev"
    sprite-env services start parsimony >/dev/null
    echo "Now running: $(cat "$R/app/RELEASE" 2>/dev/null || echo unknown) (run rollback again to switch back)"'"$WAIT_HEALTHY"
}

cmd_backup() {
  require_installed
  local out="${1:-parsimony-$NAME-$(date +%Y%m%d-%H%M%S).sqlite}"
  [ -e "$out" ] && die "$out already exists"
  remote "f=\$(mktemp -u /tmp/parsimony-snapshot-XXXXXX.sqlite); trap 'rm -f \"\$f\"' EXIT
    $RUN snapshot \"\$f\" >&2; cat \"\$f\"" >"$out.part"
  mv "$out.part" "$out"
  log "Saved $out ($(wc -c <"$out" | tr -d ' ') bytes)"
}

cmd_import_db() {
  local file="${1:-}"
  [ -n "$file" ] && [ -f "$file" ] || die "usage: import-db FILE"
  head -c 16 "$file" | grep -q '^SQLite format 3' || die "$file is not an SQLite database"
  require_installed
  if [ -t 0 ]; then
    read -r -p "Replace the database on Sprite \"$NAME\" with $file? [y/N] " answer
    [ "$answer" = y ] || [ "$answer" = Y ] || die "cancelled"
  fi
  log "Uploading $file"
  sprite exec -s "$NAME" --stdin -- bash -c 'cat > "$HOME/parsimony/data/import.sqlite.part"' <"$file"
  remote "R=$REMOTE_ROOT; D=\"\$R/data\"
    sprite-env services stop parsimony >/dev/null || true
    if [ -f \"\$D/parsimony.sqlite\" ]; then
      mkdir -p \"\$D/backups\"; keep=\"\$D/backups/pre-import-\$(date -u +%Y%m%d-%H%M%S).sqlite\"
      $RUN snapshot \"\$keep\" && echo \"Kept the previous database as \$keep\"
    fi
    rm -f \"\$D/parsimony.sqlite-wal\" \"\$D/parsimony.sqlite-shm\"
    mv \"\$D/import.sqlite.part\" \"\$D/parsimony.sqlite\"
    sprite-env services start parsimony >/dev/null; $WAIT_HEALTHY"
}

case "$COMMAND" in
  deploy) cmd_deploy "$@" ;;
  url) cmd_url ;;
  status) cmd_status ;;
  logs) cmd_logs "$@" ;;
  users) cmd_users "$@" ;;
  config) cmd_config ;;
  restart) cmd_restart ;;
  rollback) cmd_rollback ;;
  backup) cmd_backup "$@" ;;
  import-db) cmd_import_db "$@" ;;
  *) usage >&2; exit 2 ;;
esac
