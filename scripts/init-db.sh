#!/bin/sh
# Idempotent database bootstrap: role, migrations, RLS, optional demo seed.
set -eu

: "${MIGRATE_DATABASE_URL:?MIGRATE_DATABASE_URL is required}"
: "${APP_DB_PASSWORD:?APP_DB_PASSWORD is required}"
APP_DB_USER="${APP_DB_USER:-app_user}"
# psql/libpq rejects Prisma-specific query params such as ?schema=public.
PSQL_URL="${MIGRATE_DATABASE_URL%%\?*}"

echo "[init-db] ensuring role ${APP_DB_USER}"
psql "$PSQL_URL" -v ON_ERROR_STOP=1 \
  -v app_user="$APP_DB_USER" -v app_password="$APP_DB_PASSWORD" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'app_user', :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_user')
\gexec
SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', :'app_user', :'app_password')
\gexec
SQL

echo "[init-db] applying migrations"
DATABASE_URL="$MIGRATE_DATABASE_URL" npx --no-install prisma migrate deploy

echo "[init-db] applying row-level security"
for sql in prisma/sql/*.sql; do
  echo "[init-db]   $sql"
  psql "$PSQL_URL" -v ON_ERROR_STOP=1 -v app_user="$APP_DB_USER" -f "$sql"
done

if [ "${SEED_DEMO:-false}" = "true" ]; then
  echo "[init-db] seeding demo data"
  node prisma/seed.mjs
fi

echo "[init-db] done"
