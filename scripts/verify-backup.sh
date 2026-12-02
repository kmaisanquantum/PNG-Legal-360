#!/bin/sh
set -eu

DUMP="${1:-}"
[ -n "$DUMP" ] || { echo "usage: $0 <backup.dump>" >&2; exit 1; }
[ -f "$DUMP" ] || { echo "backup not found: $DUMP" >&2; exit 1; }

if [ -f "$DUMP.sha256" ]; then
  (cd "$(dirname "$DUMP")" && sha256sum -c "$(basename "$DUMP").sha256")
fi
pg_restore --list "$DUMP" >/dev/null
echo "backup archive is readable: $DUMP"
