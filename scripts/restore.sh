#!/bin/sh
set -eu

: "${MIGRATE_DATABASE_URL:?set MIGRATE_DATABASE_URL to the schema-owner connection}"
DUMP="${1:-}"
[ -n "$DUMP" ] || { echo "usage: $0 <backup.dump|backup.dump.gpg>" >&2; exit 1; }
[ -f "$DUMP" ] || { echo "backup not found: $DUMP" >&2; exit 1; }
[ "${RESTORE_CONFIRM:-}" = "yes" ] || {
  echo "Refusing to overwrite the database. Re-run with RESTORE_CONFIRM=yes." >&2
  exit 1
}

URL="${MIGRATE_DATABASE_URL%%\?*}"
CLEANUP=""
case "$DUMP" in
  *.gpg)
    if [ -n "${BACKUP_GPG_PASSPHRASE_FILE:-}" ]; then
      CLEANUP="$(mktemp)"
      gpg --batch --yes --decrypt --passphrase-file "$BACKUP_GPG_PASSPHRASE_FILE" \
        --output "$CLEANUP" "$DUMP"
      DUMP="$CLEANUP"
    else
      echo "encrypted backup requires BACKUP_GPG_PASSPHRASE_FILE or an imported private key" >&2
      exit 1
    fi
    ;;
esac

echo "restoring $DUMP into ${URL##*@}"
pg_restore --clean --if-exists --no-owner --no-privileges --dbname "$URL" "$DUMP"

echo "re-applying row-level security"
for f in prisma/sql/*.sql; do
  psql "$URL" -v ON_ERROR_STOP=1 -v app_user="${APP_DB_USER:-app_user}" -f "$f"
done

[ -z "$CLEANUP" ] || rm -f "$CLEANUP"
echo "restore complete. Restart the API and verify /api/health."
