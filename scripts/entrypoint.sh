#!/bin/sh
set -eu

: "${MIGRATE_DATABASE_URL:?MIGRATE_DATABASE_URL is required}"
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
