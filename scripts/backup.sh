#!/bin/sh
set -eu

: "${MIGRATE_DATABASE_URL:?set MIGRATE_DATABASE_URL to the schema-owner connection}"
OUT_DIR="${BACKUP_DIR:-./backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
URL="${MIGRATE_DATABASE_URL%%\?*}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="$OUT_DIR/deepslegal-$STAMP.dump"

mkdir -p "$OUT_DIR"
pg_dump --format=custom --no-owner --no-privileges --file "$FILE" "$URL"
sha256sum "$FILE" > "$FILE.sha256"
echo "backup written: $FILE"
echo "checksum: $(cut -d' ' -f1 "$FILE.sha256")"

# Retention: remove dumps older than the configured number of days.
find "$OUT_DIR" -name 'deepslegal-*.dump' -type f -mtime "+$RETENTION_DAYS" -print -delete || true
find "$OUT_DIR" -name 'deepslegal-*.dump.sha256' -type f -mtime "+$RETENTION_DAYS" -print -delete || true
