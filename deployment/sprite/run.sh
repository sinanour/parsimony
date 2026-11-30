#!/usr/bin/env bash
# Runs on the Sprite. Loads the configuration and starts Parsimony or one of its tools.
#
#   run.sh <root> server             # the Sprite service's command (see install.sh)
#   run.sh <root> users <args...>    # the user administration CLI
#   run.sh <root> snapshot <file>    # a consistent copy of the live database
#
# <root> is the install directory (~/parsimony). It's passed explicitly because a service may start
# without HOME set.
set -euo pipefail

ROOT="${1:?usage: run.sh <root> server|users|snapshot}"
MODE="${2:?usage: run.sh <root> server|users|snapshot}"
shift 2

export PATH="$ROOT/node/bin:$PATH"
if [ -f "$ROOT/config.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$ROOT/config.env"
  set +a
fi
# Fixed by the install layout; config.env can't move them.
export NODE_ENV=production
export HOST=0.0.0.0
export PORT=8080
export DATA_DIR="$ROOT/data"
export DATABASE_PATH="$ROOT/data/parsimony.sqlite"
export BACKUP_DIR="$ROOT/data/backups"
export WEB_DIST="$ROOT/app/web-frontend/dist"

cd "$ROOT/app"
NODE=(node --disable-warning=ExperimentalWarning)
case "$MODE" in
  server) exec "${NODE[@]}" --import tsx backend-api/src/index.ts ;;
  users) exec "${NODE[@]}" --import tsx backend-api/src/cli/users.ts "$@" ;;
  snapshot)
    OUT="${1:?usage: run.sh <root> snapshot <file>}"
    case "$OUT" in *"'"*) echo "snapshot path must not contain a quote" >&2; exit 2 ;; esac
    rm -f "$OUT"
    # \x27 is a single quote: VACUUM INTO '<file>'.
    exec "${NODE[@]}" -e '
      const { DatabaseSync } = require("node:sqlite");
      const [db, out] = process.argv.slice(1);
      new DatabaseSync(db, { readOnly: true }).exec("VACUUM INTO \x27" + out + "\x27");
    ' "$DATABASE_PATH" "$OUT"
    ;;
  *) echo "unknown mode: $MODE" >&2; exit 2 ;;
esac
