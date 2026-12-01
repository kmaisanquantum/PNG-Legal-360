#!/bin/sh
set -eu

# Fail with one actionable message instead of dying on the first missing var.
missing=""
for name in MIGRATE_DATABASE_URL DATABASE_URL APP_DB_PASSWORD ADMIN_TOKEN; do
  eval "value=\${${name}:-}"
  [ -n "$value" ] || missing="$missing $name"
done
if [ -n "$missing" ]; then
  echo "[entrypoint] missing required environment variables:$missing" >&2
  echo "[entrypoint] An Application (Dockerfile) resource has no database of its own." >&2
  echo "[entrypoint] Add a PostgreSQL resource and set DATABASE_URL + MIGRATE_DATABASE_URL," >&2
  echo "[entrypoint] or deploy docker-compose.yml as a Docker Compose resource instead." >&2
  echo "[entrypoint] See DEPLOYMENT.md for both options." >&2
  exit 1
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
exec node dist/server.js
