#!/bin/sh
# Coolify and other hosts may override the image CMD with `npm start`.
# Delegate to the entrypoint when the container owns its PostgreSQL, so the
# database, roles, migrations and RLS are bootstrapped even then.
set -eu

if [ "${EMBEDDED_DB:-false}" = "true" ]; then
  if [ ! -f scripts/entrypoint.sh ]; then
    echo "[start] EMBEDDED_DB=true but scripts/entrypoint.sh is missing" >&2
    exit 1
  fi
  exec sh scripts/entrypoint.sh
fi

exec node dist/server.js
