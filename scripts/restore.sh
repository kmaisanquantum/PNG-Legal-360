#!/bin/sh
set -eu

: "${MIGRATE_DATABASE_URL:?set MIGRATE_DATABASE_URL to the schema-owner connection}"
DUMP="${1:-}"
[ -n "$DUMP" ] || { echo "usage: $0 <backup.dump>" >&2; exit 1; }
[ -f "$DUMP" ] || { echo "backup not found: $DUMP" >&2; exit 1; }
[ "${RESTORE_CONFIRM:-}" = "yes" ] || {
  echo "Refusing to overwrite the database. Re-run with RESTORE_CONFIRM=yes." >&2
  exit 1
}

URL="${MIGRATE_DATABASE_URL%%\?*}"
echo "restoring $DUMP into ${URL##*@}"
pg_restore --clean --if-exists --no-owner --no-privileges --dbname "$URL" "$DUMP"

echo "re-applying row-level security"
for f in prisma/sql/*.sql; do
  psql "$URL" -v ON_ERROR_STOP=1 -v app_user="${APP_DB_USER:-app_user}" -f "$f"
done

echo "restore complete. Restart the API and verify /api/health."
