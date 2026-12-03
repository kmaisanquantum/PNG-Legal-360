#!/bin/sh
set -eu

: "${MIGRATE_DATABASE_URL:?set MIGRATE_DATABASE_URL to the schema-owner connection}"
OUT_DIR="${BACKUP_DIR:-./backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
STORAGE_DIR="${STORAGE_DIR:-./storage}"
URL="${MIGRATE_DATABASE_URL%%\?*}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="$OUT_DIR/pnglegal360-$STAMP.dump"

mkdir -p "$OUT_DIR"

encrypt_file() {
  target="$1"
  if [ -n "${BACKUP_GPG_RECIPIENT:-}" ]; then
    gpg --batch --yes --trust-model always --recipient "$BACKUP_GPG_RECIPIENT" \
      --output "$target.gpg" --encrypt "$target"
    rm -f "$target"
    echo "$target.gpg"
    return
  fi
  if [ -n "${BACKUP_GPG_PASSPHRASE_FILE:-}" ]; then
    [ -r "$BACKUP_GPG_PASSPHRASE_FILE" ] || {
      echo "backup passphrase file is not readable: $BACKUP_GPG_PASSPHRASE_FILE" >&2
      exit 1
    }
    gpg --batch --yes --symmetric --cipher-algo AES256 \
      --passphrase-file "$BACKUP_GPG_PASSPHRASE_FILE" \
      --output "$target.gpg" "$target"
    rm -f "$target"
    echo "$target.gpg"
    return
  fi
  echo "$target"
}

pg_dump --format=custom --no-owner --no-privileges --file "$FILE" "$URL"
DB_ARCHIVE="$(encrypt_file "$FILE")"
sha256sum "$DB_ARCHIVE" > "$DB_ARCHIVE.sha256"
echo "database backup written: $DB_ARCHIVE"
echo "checksum: $(cut -d' ' -f1 "$DB_ARCHIVE.sha256")"

if [ "${BACKUP_INCLUDE_FILES:-false}" = "true" ] && [ -d "$STORAGE_DIR" ]; then
  FILES="$OUT_DIR/storage-$STAMP.tar.gz"
  tar -czf "$FILES" -C "$(dirname "$STORAGE_DIR")" "$(basename "$STORAGE_DIR")"
  FILES_ARCHIVE="$(encrypt_file "$FILES")"
  sha256sum "$FILES_ARCHIVE" > "$FILES_ARCHIVE.sha256"
  echo "file backup written: $FILES_ARCHIVE"
fi

# Retention: remove archives older than the configured number of days.
find "$OUT_DIR" -type f \( -name 'pnglegal360-*' -o -name 'storage-*' \) -mtime "+$RETENTION_DAYS" -print -delete || true
