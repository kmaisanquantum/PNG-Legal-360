#!/bin/sh
set -eu

# EMBEDDED_DB accepts true/1/yes, case-insensitively.
EMBEDDED_DB="$(printf '%s' "${EMBEDDED_DB:-false}" | tr '[:upper:]' '[:lower:]')"
case "$EMBEDDED_DB" in
  1|true|yes) EMBEDDED_DB=true ;;
  *) EMBEDDED_DB=false ;;
esac
export EMBEDDED_DB

PGDATA_ROOT="${PGDATA_ROOT:-/var/lib/postgresql/data}"
PGDATA="${PGDATA:-$PGDATA_ROOT/pg}"
DB_PORT="${PGPORT:-5432}"
DB_NAME="${POSTGRES_DB:-deepslegal}"
APP_DB_USER="${APP_DB_USER:-app_user}"
PGBIN=""

# The container starts as root only so a pre-existing, root-owned data volume
# (for example one created by an older image) can be made writable. It then
# immediately drops to the unprivileged node user; no long-running process
# (PostgreSQL or Node) runs as root.
if [ "$(id -u)" = "0" ]; then
  NODE_UID="$(id -u node)"
  if [ "$EMBEDDED_DB" = "true" ]; then
    echo "[entrypoint] started as root: preparing $PGDATA_ROOT for embedded PostgreSQL"
    mkdir -p "$PGDATA_ROOT"
    if [ "$(stat -c '%u' "$PGDATA_ROOT" 2>/dev/null || echo '')" != "$NODE_UID" ]; then
      echo "[entrypoint] fixing ownership of $PGDATA_ROOT -> node (uid $NODE_UID)"
      chown -R node:node "$PGDATA_ROOT" 2>/dev/null \
        || echo "[entrypoint] warning: could not chown $PGDATA_ROOT (will retry as node)" >&2
    fi
  fi
  echo "[entrypoint] dropping privileges to node"
  exec gosu node "$0" "$@"
fi

if [ "$EMBEDDED_DB" = "true" ]; then
  # Single-container mode: run PostgreSQL inside this container. Use a volume
  # mounted at $PGDATA_ROOT or data is lost on redeploy.
  missing=""
  for name in SESSION_SECRET ADMIN_TOKEN PLATFORM_ADMIN_PASSWORD; do
    eval "value=\${${name}:-}"
    [ -n "$value" ] || missing="$missing $name"
  done
  if [ -n "$missing" ]; then
    echo "[entrypoint] missing required environment variables:$missing" >&2
    echo "[entrypoint] set them on the resource when EMBEDDED_DB=true (see DEPLOYMENT.md Option C)." >&2
    exit 1
  fi
  PGBIN="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)"
  [ -n "$PGBIN" ] || { echo "[entrypoint] embedded PostgreSQL binaries not found" >&2; exit 1; }
  mkdir -p "$PGDATA" 2>/dev/null || true
  if [ ! -d "$PGDATA" ] || [ ! -w "$PGDATA" ]; then
    echo "[entrypoint] $PGDATA is not writable by uid $(id -u)." >&2
    echo "[entrypoint] The volume mounted at $PGDATA_ROOT must be writable by uid 1000 (node)." >&2
    echo "[entrypoint] A root-owned volume is chowned automatically on startup, so this means the" >&2
    echo "[entrypoint] mount is read-only or on a filesystem that ignores chown. Fix it by deleting" >&2
    echo "[entrypoint] and recreating the volume, or chowning a bind mount to 1000:1000." >&2
    exit 1
  fi

  PASSFILE="$PGDATA_ROOT/.app_db_password"
  if [ -n "${APP_DB_PASSWORD:-}" ]; then
    :
  elif [ -f "$PASSFILE" ]; then
    APP_DB_PASSWORD="$(cat "$PASSFILE")"
  else
    APP_DB_PASSWORD="$(openssl rand -hex 24)"
    printf '%s' "$APP_DB_PASSWORD" > "$PASSFILE"
    chmod 600 "$PASSFILE"
  fi
  export APP_DB_PASSWORD

  if [ ! -s "$PGDATA/PG_VERSION" ]; then
    echo "[entrypoint] initialising embedded PostgreSQL"
    "$PGBIN/initdb" -D "$PGDATA" -U migrator --auth=trust \
      --encoding=UTF8 --locale=C.UTF-8 >/dev/null
  fi

  echo "[entrypoint] starting embedded PostgreSQL"
  "$PGBIN/pg_ctl" -D "$PGDATA" -l "$PGDATA/postgres.log" -w \
    -o "-c listen_addresses=127.0.0.1 -p $DB_PORT -c unix_socket_directories=$PGDATA" start

  if ! "$PGBIN/psql" -h 127.0.0.1 -p "$DB_PORT" -U migrator -d postgres -tAc \
      "SELECT 1 FROM pg_database WHERE datname='$DB_NAME'" | grep -q 1; then
    "$PGBIN/createdb" -h 127.0.0.1 -p "$DB_PORT" -U migrator "$DB_NAME"
  fi

  export MIGRATE_DATABASE_URL="postgresql://migrator@127.0.0.1:$DB_PORT/$DB_NAME?schema=public"
  export DATABASE_URL="postgresql://$APP_DB_USER:$APP_DB_PASSWORD@127.0.0.1:$DB_PORT/$DB_NAME?schema=public"
else
  missing=""
  for name in MIGRATE_DATABASE_URL DATABASE_URL APP_DB_PASSWORD SESSION_SECRET ADMIN_TOKEN PLATFORM_ADMIN_PASSWORD; do
    eval "value=\${${name}:-}"
    [ -n "$value" ] || missing="$missing $name"
  done
  if [ -n "$missing" ]; then
    echo "[entrypoint] missing required environment variables:$missing" >&2
    echo "[entrypoint] Either set EMBEDDED_DB=true to run PostgreSQL in this container," >&2
    echo "[entrypoint] or add a PostgreSQL resource and set DATABASE_URL + MIGRATE_DATABASE_URL," >&2
    echo "[entrypoint] or deploy docker-compose.yml as a Docker Compose resource instead." >&2
    echo "[entrypoint] See DEPLOYMENT.md for all three options." >&2
    exit 1
  fi
fi

# psql/libpq rejects Prisma-specific query params such as ?schema=public.
READY_URL="${MIGRATE_DATABASE_URL%%\?*}"

echo "[entrypoint] waiting for database"
attempt=0
until pg_isready -d "$READY_URL" -q; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 60 ]; then
    echo "[entrypoint] database did not become ready in time" >&2
    exit 1
  fi
  sleep 2
done

sh scripts/init-db.sh

echo "[entrypoint] starting API on port ${PORT:-3000}"

if [ "$EMBEDDED_DB" = "true" ]; then
  node dist/server.js &
  APP_PID=$!
  cleanup() {
    kill -TERM "$APP_PID" 2>/dev/null || true
    wait "$APP_PID" 2>/dev/null || true
    "$PGBIN/pg_ctl" -D "$PGDATA" -m fast -w stop >/dev/null 2>&1 || true
  }
  on_term() { cleanup; exit 0; }
  trap on_term TERM INT
  STATUS=0
  wait "$APP_PID" || STATUS=$?
  cleanup
  exit "$STATUS"
else
  exec node dist/server.js
fi
